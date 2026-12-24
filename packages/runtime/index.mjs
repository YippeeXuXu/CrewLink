import { meetingGenerator } from './meeting-notes.mjs';
import { SchedulerEngine } from './scheduler-engine.mjs';
import { createAutoMemory } from './auto-memory.mjs';
import { memoryRedactor } from './auto-memory-redaction.mjs';
import { KnowledgeStore } from './knowledge-store.mjs';
import { Operations, independentReview } from './operations.mjs';
import { BusinessApps } from './business-apps.mjs';
import { ChatAttachments } from './chat-attachments.mjs';
import { ChatInteractions } from './chat-interactions.mjs';
import { mkdirSync, realpathSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProjectFileAuthSerializer } from '../core/contracts/file-gateway.mjs';
import { SqliteRunLedger } from '../core/contracts/run-ledger.mjs';
import { WorkspaceStore } from './workspace-store.mjs';
import { ProviderRegistry } from './provider-registry.mjs';
import { UsageLedger } from './usage-ledger.mjs';
import { ApprovalGateway } from './approval-gateway.mjs';
import { FileCommitGateway } from './file-commit-gateway.mjs';
import { AgentEngine } from './agent-engine.mjs';
import { SkillRegistry } from './skill-registry.mjs';

export * from './workspace-store.mjs';
export * from './provider-registry.mjs';
export * from './usage-ledger.mjs';
export * from './approval-gateway.mjs';
export * from './file-commit-gateway.mjs';
export * from './agent-engine.mjs';
export * from './skill-registry.mjs';
/** Trusted main-process facade. Do not expose service objects or provider bindings over IPC. */
export function createCrewLinkRuntime({ hotUpdater, dataDir, rootDir, localSkillDirs, autoMemoryIdleMs, autoMemoryIntervalMs, embeddingDir = fileURLToPath(new URL('../../.cache/bundled-embedding/', import.meta.url)),
  secretService, docWorkerHost, printPdf, trashItem, streamFn, fetchFn, streamIdleTimeoutMs, streamRetryBaseMs, ocr, publicFetch, searchEndpoint, searchKey }) {
  if (typeof dataDir !== 'string' || !dataDir) throw new TypeError('dataDir required');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const serializer = new ProjectFileAuthSerializer();
  const workspaceStore = new WorkspaceStore(join(dataDir, 'workspace.sqlite'), { serializer, secretService, rootDir, dataDir, defaultProjectsRoot: join(dataDir, 'projects') });
  const providerRegistry = new ProviderRegistry({ secretService, workspaceStore, fetchFn });
  const audit = new Operations(dataDir, workspaceStore);
  const knowledge = new KnowledgeStore({ dataDir, workspaceStore, embeddingDir,
    redactMemory:memoryRedactor(workspaceStore,providerRegistry,secretService) });
  const business = new BusinessApps({ dataDir, docWorkerHost, workspaceStore });
  const reviewOperation = independentReview({audit,workspaceStore,providerRegistry,fetchFn});
  const usageLedger = new UsageLedger(join(dataDir, 'usage.sqlite'));
  const skillRegistry = new SkillRegistry(join(dataDir, 'skills.sqlite'), { localSkillDirs });
  const approvalGateway = new ApprovalGateway(join(dataDir, 'approvals.sqlite'), { serializer, workspaceStore, audit });
  const attachments = new ChatAttachments({ dataDir, docWorkerHost, ocr });
  const interactions = new ChatInteractions();
  const fileGateway = new FileCommitGateway({ dataDir, workspaceStore, approvalGateway, docWorkerHost, serializer, audit });
  const runLedger = new SqliteRunLedger(join(dataDir, 'runs.sqlite'));
  const recoveredRuns = runLedger.recoverPendingRuns();
  const scheduler = new SchedulerEngine(workspaceStore,undefined,{
    ledger:runLedger, files:fileGateway, activeChain:id=>engine.chainCompletion(id),
  });
  const autoMemory = createAutoMemory({ workspaceStore, knowledge, providerRegistry, audit, engine:() => engine,
    idleMs:autoMemoryIdleMs, intervalMs:autoMemoryIntervalMs });
  // Keep installation, source changes and restart out of the model's capabilities.
  const appUpdates = hotUpdater && { status:() => hotUpdater.status(), check:() => hotUpdater.check() };
  const engine = new AgentEngine({ appUpdates, autoMemory, scheduler, dataDir:realpathSync(dataDir), reviewOperation, publicFetch, searchEndpoint, searchKey, knowledge, docWorkerHost, printPdf, trashItem, audit, workspaceStore, providerRegistry, skillRegistry, usageLedger, approvalGateway, fileGateway, runLedger, streamFn, fetchFn, streamIdleTimeoutMs, streamRetryBaseMs, attachments, interactions });
  let closing, recovered = false;
  const closeHandlers = new Set();
  function close() {
    return closing ??= (async () => {
      scheduler.dispose(); interactions.close(); approvalGateway.shutdown();
      // Desktop transports can still be draining work against the workspace.
      const results = await Promise.allSettled([...closeHandlers].map(async fn => fn()));
      closeHandlers.clear();
      await autoMemory.dispose(); await engine.close(); await serializer.drain();
      try { await docWorkerHost?.close?.(); }
      finally { for (const service of [attachments, fileGateway, approvalGateway, business, knowledge, audit, usageLedger, skillRegistry, workspaceStore, runLedger]) service.close(); }
      const failure = results.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    })();
  }
  function completeStartup() {
    if (recovered) return;
    // The retired journal used a dedicated database. Never open or modify a backup.
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try { unlinkSync(join(dataDir, 'work.sqlite' + suffix)); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    recovered = true;
    engine.recoverDelegations();
  }
  return { completeStartup, appUpdates, scheduler, autoMemory, knowledge, audit, business, attachments, interactions, workspaceStore, providerRegistry, skillRegistry, usageLedger, approvalGateway, fileGateway, runLedger, engine, recoveredRuns,
    generateMeeting: meetingGenerator({ workspaceStore, providerRegistry, streamFn, fetchFn }),
    initialize: actor => {
      const company = workspaceStore.initialize(actor);
      knowledge.initialize(actor);
      providerRegistry.migrateLegacy(undefined, actor);
      completeStartup();
      autoMemory.start(actor);
      return company;
    },
    onClose(fn) {
      if (closing) throw new Error('Runtime is closing');
      closeHandlers.add(fn);
      return () => closeHandlers.delete(fn);
    },
    close, dispose:close,
  };
}
