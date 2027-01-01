import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import vm from 'node:vm';

const pluginRoot =
  process.env.DSH_CACHE_CLEANER_ROOT ??
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const { createRegistryAdapter } = await import(pathToFileURL(path.join(pluginRoot, 'index.js')).href);
const { applyConversationDeletion, planConversationDeletion } = await import(
  pathToFileURL(path.join(pluginRoot, 'lib', 'conversations.mjs')).href
);

const SESSION_ID = 'session-11111111-2222-4333-8444-555555555555';
const log = { warn() {}, info() {} };

function fakeWorkspace(id, sessionIds, calls, lookup = true) {
  const workspace = {
    id,
    get sessionIds() {
      return typeof sessionIds === 'function' ? sessionIds() : sessionIds;
    },
    async detachSession(sessionId) {
      calls.push({ action: 'detach', workspace: id, sessionId, fileExists: lookup });
    },
  };
  return workspace;
}

function fakeRegistry(calls, workspaces, resolveOwner) {
  return {
    list: () => workspaces,
    async unarchiveSession(sessionId) {
      calls.push({ action: 'unarchive', sessionId });
    },
    resolveBySession: resolveOwner
      ? (sessionId) => resolveOwner(sessionId)
      : undefined,
  };
}

test('通过当前 Workspace.sessionIds getter 找到归属并只 detach 一次', async () => {
  const calls = [];
  const owner = fakeWorkspace('ws-owner', [SESSION_ID], calls);
  const other = fakeWorkspace('ws-other', ['session-99999999-2222-4333-8444-555555555555'], calls);
  const registry = fakeRegistry(calls, [owner, other], (id) => (id === SESSION_ID ? owner : undefined));
  const adapter = createRegistryAdapter({ get: (name) => (name === 'workspaceRegistry' ? registry : undefined) }, log);

  await adapter.unarchive(SESSION_ID);
  await adapter.detachWorkspaceSlot(SESSION_ID);

  assert.deepEqual(
    calls.map(({ action, workspace, sessionId }) => ({ action, workspace, sessionId })),
    [
      { action: 'unarchive', workspace: undefined, sessionId: SESSION_ID },
      { action: 'detach', workspace: 'ws-owner', sessionId: SESSION_ID },
    ],
  );
});

test('没有 resolveBySession 时回退到 list()，仍能识别 sessionIds getter', async () => {
  const calls = [];
  const workspace = fakeWorkspace('ws-owner', [SESSION_ID], calls);
  const registry = fakeRegistry(calls, [workspace]);
  const adapter = createRegistryAdapter({ workspaceRegistry: registry }, log);

  await adapter.detachWorkspaceSlot(SESSION_ID);

  assert.equal(calls.filter((call) => call.action === 'detach').length, 1);
  assert.equal(calls[0].workspace, 'ws-owner');
});

test('幽灵会话被 getter 过滤时仍通过 resolveBySession 清理持久引用', async () => {
  const calls = [];
  const workspace = fakeWorkspace('ws-owner', [], calls);
  const registry = fakeRegistry(calls, [workspace], () => workspace);
  const adapter = createRegistryAdapter({ get: () => registry }, log);

  await adapter.detachWorkspaceSlot(SESSION_ID);

  assert.deepEqual(calls, [
    { action: 'detach', workspace: 'ws-owner', sessionId: SESSION_ID, fileExists: true },
  ]);
});

test('兼容旧版 record.sessionIds，不回归旧宿主', async () => {
  const calls = [];
  const workspace = {
    id: 'ws-legacy',
    record: { sessionIds: [SESSION_ID] },
    async detachSession(sessionId) {
      calls.push({ action: 'detach', workspace: this.id, sessionId });
    },
  };
  const registry = fakeRegistry(calls, [workspace]);
  const adapter = createRegistryAdapter({ get: () => registry }, log);

  await adapter.detachWorkspaceSlot(SESSION_ID);

  assert.deepEqual(calls, [{ action: 'detach', workspace: 'ws-legacy', sessionId: SESSION_ID }]);
});

test('apply 路径先删会话文件，再调用 unarchive 与 detach', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-cc-remediation-'));
  const dshHome = path.join(root, '.dsh');
  const dir = path.join(dshHome, 'sessions', '--test-workspace--', SESSION_ID);
  const file = path.join(dir, 'session.v4.jsonl');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(file, '{"type":"session"}\n', 'utf8');

  const calls = [];
  const workspace = fakeWorkspace('ws-owner', [SESSION_ID], calls);
  const registry = fakeRegistry(calls, [workspace], () => workspace);

  registry.unarchiveSession = async function (sessionId) {
    const fileExists = await fs
      .access(file)
      .then(() => true)
      .catch(() => false);
    calls.push({ action: 'unarchive', sessionId, fileExists });
  };

  const adapter = createRegistryAdapter({ get: () => registry }, log);
  const plan = {
    targets: [
      {
        id: SESSION_ID,
        dir,
        logPaths: [file],
        sizeBytes: 18,
        isGhost: false,
        children: [],
      },
    ],
    projcacheFiles: [],
    attachments: [],
    tempDirs: [],
    tempRoots: [],
    warnings: [],
  };

  try {
    const result = await applyConversationDeletion(plan, {
      registry: adapter,
      dshHome,
    });
    assert.equal(result.ok, true);
    assert.equal(result.deleted.sessions, 1);
    assert.equal(
      await fs
        .access(file)
        .then(() => true)
        .catch(() => false),
      false,
    );
    assert.deepEqual(
      calls.map(({ action, sessionId, fileExists, workspace: ws }) => ({
        action,
        sessionId,
        fileExists,
        workspace: ws,
      })),
      [
        { action: 'unarchive', sessionId: SESSION_ID, fileExists: false, workspace: undefined },
        { action: 'detach', sessionId: SESSION_ID, fileExists: true, workspace: 'ws-owner' },
      ],
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('幽灵归档目标没有文件时仍会 unarchive 并 detach，可清理历史残留', async () => {
  const calls = [];
  const workspace = fakeWorkspace('ws-owner', [], calls);
  const registry = fakeRegistry(calls, [workspace], () => workspace);
  const adapter = createRegistryAdapter({ get: () => registry }, log);
  const plan = {
    targets: [{ id: SESSION_ID, logPaths: [], dir: null, sizeBytes: 0, isGhost: true, children: [] }],
    projcacheFiles: [],
    attachments: [],
    tempDirs: [],
    tempRoots: [],
    warnings: [],
  };

  const result = await applyConversationDeletion(plan, { registry: adapter, dshHome: os.tmpdir() });

  assert.equal(result.ok, true);
  assert.equal(result.deleted.sessions, 0);
  assert.deepEqual(
    calls.map(({ action, sessionId, workspace: ws }) => ({ action, sessionId, workspace: ws })),
    [
      { action: 'unarchive', sessionId: SESSION_ID, workspace: undefined },
      { action: 'detach', sessionId: SESSION_ID, workspace: 'ws-owner' },
    ],
  );
});

test('在线真实删除优先调用 registry.deleteSession，成功后不再重复手工删除或 detach', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-cc-remediation-'));
  const dshHome = path.join(root, '.dsh');
  const dir = path.join(dshHome, 'sessions', '--test-workspace--', SESSION_ID);
  const file = path.join(dir, 'session.v4.jsonl');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(file, '{"type":"session"}\n', 'utf8');

  const calls = [];
  const workspace = fakeWorkspace('ws-owner', [SESSION_ID], calls);
  const registry = fakeRegistry(calls, [workspace], () => workspace);
  registry.deleteSession = async (sessionId) => {
    calls.push({ action: 'registry-delete', sessionId });
    await fs.rm(file, { force: true });
    await fs.rm(dir, { recursive: true, force: true });
    return [sessionId];
  };
  const adapter = createRegistryAdapter({ get: () => registry }, log);
  const plan = {
    registryDelete: true,
    targets: [
      { id: SESSION_ID, dir, logPaths: [file], sizeBytes: 18, isGhost: false, children: [] },
    ],
    projcacheFiles: [],
    attachments: [],
    tempDirs: [],
    tempRoots: [],
    warnings: [],
  };

  try {
    const result = await applyConversationDeletion(plan, { registry: adapter, dshHome });
    assert.equal(result.ok, true);
    assert.equal(result.deleted.sessions, 1);
    assert.equal(
      await fs
        .access(file)
        .then(() => true)
        .catch(() => false),
      false,
    );
    assert.deepEqual(calls.map((call) => call.action), ['registry-delete']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('registry.deleteSession 失败时回退到手工删除并继续 unarchive/detach', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-cc-remediation-'));
  const dshHome = path.join(root, '.dsh');
  const dir = path.join(dshHome, 'sessions', '--test-workspace--', SESSION_ID);
  const file = path.join(dir, 'session.v4.jsonl');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(file, '{"type":"session"}\n', 'utf8');

  const calls = [];
  const workspace = fakeWorkspace('ws-owner', [SESSION_ID], calls);
  const registry = fakeRegistry(calls, [workspace], () => workspace);
  registry.deleteSession = async (sessionId) => {
    calls.push({ action: 'registry-delete-failed', sessionId });
    throw new Error('injected registry failure');
  };
  const adapter = createRegistryAdapter({ get: () => registry }, log);
  const plan = {
    registryDelete: true,
    targets: [
      { id: SESSION_ID, dir, logPaths: [file], sizeBytes: 18, isGhost: false, children: [] },
    ],
    projcacheFiles: [],
    attachments: [],
    tempDirs: [],
    tempRoots: [],
    warnings: [],
  };

  try {
    const result = await applyConversationDeletion(plan, { registry: adapter, dshHome });
    assert.equal(result.ok, true);
    assert.equal(result.deleted.sessions, 1);
    assert.ok(result.warnings.some((warning) => warning.includes('registry.deleteSession')));
    assert.ok(result.warnings.some((warning) => warning.includes('falling back to file deletion')));
    assert.deepEqual(calls.map((call) => call.action), ['registry-delete-failed', 'unarchive', 'detach']);
    assert.equal(
      await fs
        .access(file)
        .then(() => true)
        .catch(() => false),
      false,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('计划仅在级联、无告警、无拦截目标时启用官方 deleteSession', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-cc-remediation-plan-'));
  const dshHome = path.join(root, '.dsh');
  const dir = path.join(dshHome, 'sessions', '--test-workspace--', SESSION_ID);
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(path.join(dshHome, 'storages'), { recursive: true });
  const header = {
    type: 'session',
    version: 4,
    id: SESSION_ID,
    createdAt: 1798680000000,
    cwd: 'D:\\test',
    isSeeded: false,
    agentPreset: 'standard',
  };
  const compressed = zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`, 'utf8'));
  await fs.writeFile(path.join(dir, 'session.v4.jsonl.zstd'), compressed);
  await fs.writeFile(
    path.join(dshHome, 'storages', 'workspace.json'),
    JSON.stringify({
      unit: { name: 'workspace', version: 3 },
      global: {
        initialized: true,
        workspaceIds: [],
        archivedSessionIds: [SESSION_ID],
        pinnedSessionIds: [],
      },
      tables: { workspaces: {}, environments: {} },
    }),
    'utf8',
  );

  try {
    const normal = await planConversationDeletion({ dshHome, sessionIds: [SESSION_ID] });
    assert.equal(normal.warnings.length, 0);
    assert.equal(normal.targets[0].isGhost, false);
    assert.equal(normal.registryDelete, true);

    const noCascade = await planConversationDeletion({
      dshHome,
      sessionIds: [SESSION_ID],
      cascade: false,
    });
    assert.equal(noCascade.registryDelete, false);

    const live = await planConversationDeletion({
      dshHome,
      sessionIds: [SESSION_ID],
      isLive: () => true,
    });
    assert.equal(live.targets[0].blocked.reason, 'live_session');
    assert.equal(live.registryDelete, false);

    const liveOfficial = await planConversationDeletion({
      dshHome,
      sessionIds: ['', SESSION_ID],
      isLive: () => true,
      allowLiveDelete: true,
    });
    assert.ok(liveOfficial.warnings.some((warning) => warning.includes('ignored invalid session id')));
    assert.equal(liveOfficial.targets[0].blocked, undefined);
    assert.equal(liveOfficial.targets[0].live, true);
    assert.equal(liveOfficial.registryDelete, true);

    const liveNoCascade = await planConversationDeletion({
      dshHome,
      sessionIds: [SESSION_ID],
      cascade: false,
      isLive: () => true,
      allowLiveDelete: true,
    });
    assert.equal(liveNoCascade.targets[0].blocked.reason, 'live_session');
    assert.equal(liveNoCascade.registryDelete, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('已归档的 live 会话交给官方 deleteSession() 停止并删除，不再回退到手工 unlink', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-cc-live-delete-'));
  const dshHome = path.join(root, '.dsh');
  const dir = path.join(dshHome, 'sessions', '--test-workspace--', SESSION_ID);
  const file = path.join(dir, 'session.v4.jsonl');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(file, '{"type":"session"}\n', 'utf8');
  await fs.mkdir(path.join(dshHome, 'storages'), { recursive: true });
  await fs.writeFile(
    path.join(dshHome, 'storages', 'workspace.json'),
    JSON.stringify({
      unit: { name: 'workspace', version: 3 },
      global: {
        initialized: true,
        workspaceIds: [],
        archivedSessionIds: [SESSION_ID],
        pinnedSessionIds: [],
      },
      tables: { workspaces: {}, environments: {} },
    }),
    'utf8',
  );

  const calls = [];
  const workspace = fakeWorkspace('ws-owner', [SESSION_ID], calls);
  const registry = fakeRegistry(calls, [workspace], () => workspace);
  registry.deleteSession = async (sessionId) => {
    calls.push({ action: 'registry-delete', sessionId });
    await fs.rm(dir, { recursive: true, force: true });
    return [sessionId];
  };
  const adapter = createRegistryAdapter({ get: () => registry }, log);

  try {
    const plan = await planConversationDeletion({
      dshHome,
      sessionIds: [SESSION_ID],
      isLive: () => true,
      allowLiveDelete: true,
    });
    assert.equal(plan.registryDelete, true);
    const result = await applyConversationDeletion(plan, { registry: adapter, dshHome });
    assert.equal(result.ok, true);
    assert.equal(result.deleted.sessions, 1);
    assert.deepEqual(calls.map((call) => call.action), ['registry-delete']);
    assert.equal(
      await fs
        .access(file)
        .then(() => true)
        .catch(() => false),
      false,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('live 会话官方删除失败时不再尝试手工 unlink，并返回失败结果', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-cc-live-fail-'));
  const dshHome = path.join(root, '.dsh');
  const dir = path.join(dshHome, 'sessions', '--test-workspace--', SESSION_ID);
  const file = path.join(dir, 'session.v4.jsonl');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(file, '{"type":"session"}\n', 'utf8');

  const calls = [];
  const workspace = fakeWorkspace('ws-owner', [SESSION_ID], calls);
  const registry = fakeRegistry(calls, [workspace], () => workspace);
  registry.deleteSession = async (sessionId) => {
    calls.push({ action: 'registry-delete-failed', sessionId });
    throw new Error('EBUSY: session is still live');
  };
  const adapter = createRegistryAdapter({ get: () => registry }, log);
  const plan = {
    registryDelete: true,
    targets: [
      { id: SESSION_ID, dir, logPaths: [file], sizeBytes: 18, isGhost: false, live: true, children: [] },
    ],
    projcacheFiles: [],
    attachments: [],
    tempDirs: [],
    tempRoots: [],
    warnings: [],
  };

  try {
    const result = await applyConversationDeletion(plan, { registry: adapter, dshHome });
    assert.equal(result.ok, false);
    assert.equal(result.deleted.sessions, 0);
    assert.deepEqual(calls.map((call) => call.action), ['registry-delete-failed']);
    assert.ok(result.skipped.some((entry) => entry.reason === 'registry-delete-failed'));
    assert.equal(
      await fs
        .access(file)
        .then(() => true)
        .catch(() => false),
      true,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('apply 遇到 blocked 目标时返回 result.ok=false 并记录原因', async () => {
  const plan = {
    targets: [
      {
        id: SESSION_ID,
        logPaths: [],
        dir: null,
        sizeBytes: 0,
        isGhost: false,
        children: [],
        blocked: { id: SESSION_ID, reason: 'live_session' },
      },
    ],
    projcacheFiles: [],
    attachments: [],
    tempDirs: [],
    tempRoots: [],
    warnings: [],
  };
  const result = await applyConversationDeletion(plan, { registry: null, dshHome: os.tmpdir() });
  assert.equal(result.ok, false);
  assert.equal(result.deleted.sessions, 0);
  assert.equal(result.skipped[0].reason, 'blocked');
  assert.equal(result.skipped[0].details.reason, 'live_session');
});

test('API 层在删除结果失败时返回错误信封，而不是继续返回 ok=true', async () => {
  const code = await fs.readFile(path.join(pluginRoot, 'index.js'), 'utf8');
  assert.match(code, /allowLiveDelete/);
  assert.match(code, /if \(result\.ok !== true\)[\s\S]*code: 'CONVERSATION_DELETE_FAILED'/);
  assert.match(code, /details:\s*\{[\s\S]*deleted: result\.deleted[\s\S]*skipped:/);
});

test('客户端删除成功后通过公开 sessions.refresh() 刷新 DSH 会话列表', async () => {
  const code = await fs.readFile(path.join(pluginRoot, 'client', 'client.js'), 'utf8');
  let loaded;
  const FakeReact = {
    Fragment: Symbol.for('Fragment'),
    createElement: (type, props) => ({ type, props: props || {} }),
    useState: () => [],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: (value) => ({ current: value }),
  };
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: (spec) => {
          loaded = spec;
        },
      },
    },
    console,
  };
  vm.runInNewContext(code, sandbox, { filename: 'plugin-client.js' });
  const plugin = loaded.factory((name) => {
    if (name === 'react') return FakeReact;
    throw new Error(`unexpected require: ${name}`);
  });

  assert.ok(Array.from(plugin.inject).includes('sessions'));
  const calls = [];
  const sessions = {
    async refresh() {
      calls.push('refresh');
    },
  };
  let registered;
  const ctx = {
    get: (name) => (name === 'sessions' ? sessions : undefined),
    locale: {
      getLocale: () => ({ active: 'zh' }),
      register: () => () => {},
      bind: () => (key) => key,
    },
    effect: (fn) => fn(),
    slots: {
      inject: (_name, factory) => factory(),
      register: (_meta, component) => {
        registered = component;
        return () => {};
      },
    },
  };
  plugin.apply(ctx);
  const element = registered({});
  assert.equal(typeof element.props.refreshSessions, 'function');
  await element.props.refreshSessions();
  assert.deepEqual(calls, ['refresh']);
  assert.match(code, /action === 'conversation-delete'[\s\S]*params\.apply === true[\s\S]*await refreshSessions\(\)/);
});
