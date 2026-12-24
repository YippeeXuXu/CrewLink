// Explicit host-only check. Two disposable desktops, no saved invitation or address in the output.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import iroh from '@number0/iroh';
import { createCrewLinkRuntime } from '../packages/runtime/index.mjs';
import { createDesktopService, DESKTOP_ACTOR } from '../electron/desktop-service.mjs';

test('Iroh publishes a home relay and authenticates a remote preview without advertised IPs', async t => {
  const root = mkdtempSync(join(process.env.CREWLINK_DATA_DIR || tmpdir(),'crewlink-relay-'));
  const peers = [];
  t.after(async () => {
    for (const peer of peers.reverse()) {
      await peer.service.close();
      await peer.runtime.close();
    }
    rmSync(root,{recursive:true,force:true});
  });
  function desktop(name) {
    const dataDir = join(root,name), runtime = createCrewLinkRuntime({dataDir});
    const service = createDesktopService({dataDir,runtime});
    peers.push({runtime,service});
    return service.handlers;
  }
  const host = desktop('host'), guest = desktop('guest');
  const {id:projectId} = await host['project:create']({name:'Relay probe',includeSteward:true});
  const {inviteCode,localOnly} = await host['link:createInvite']({kind:'project_group',projectId,accessLevel:'read_only'});
  assert.ok(!localOnly,'Socket binding unavailable. Only a local preview was created.');
  const payload = peers[0].runtime.workspaceStore.invitePayload(inviteCode,DESKTOP_ACTOR);
  const addr = iroh.EndpointTicket.fromString(payload.ticket).endpointAddr();
  t.diagnostic('relay=' + Boolean(addr.relayUrl()) + ' directAddresses=' + addr.directAddresses().length);
  assert.ok(addr.relayUrl(),'No relay in the generated ticket. Check access to the default Iroh relays.');
  // Force initial discovery via the relay. QUIC may subsequently upgrade to a direct path.
  payload.ticket = iroh.EndpointTicket.fromAddr(new iroh.EndpointAddr(addr.id(),addr.relayUrl(),[])).toString();
  const remoteCode = 'crewlink://v1/' + Buffer.from(JSON.stringify(payload)).toString('base64url');
  const preview = await guest['link:previewInvite']({inviteCode:remoteCode});
  assert.equal(preview.label,'Relay probe');
  assert.equal((await guest['partner:state']()).running,false);
});
