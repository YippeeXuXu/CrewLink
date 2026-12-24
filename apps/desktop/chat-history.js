// At a page boundary the renderer keeps the prior rows and grows only on request.
// A normal refresh replaces the overlapping tail, retaining earlier loaded pages.
export function mergePage(previous, result, roomId, range) {
  if (Array.isArray(result)) return {roomId,messages:result};
  const page = {...result,roomId};
  if (previous.roomId !== roomId || range.around || range.latest) return page;
  if (range.before) return {...previous,older:page.older,messages:[...page.messages,...previous.messages]};
  if (range.after) return {...previous,newer:page.newer,messages:[...previous.messages,...page.messages]};
  if (previous.newer) return previous;
  const overlap = previous.messages.findIndex(row=>row.seq===page.messages[0]?.seq);
  if (overlap <= 0) return page;
  return {...page,older:previous.older,messages:[...previous.messages.slice(0,overlap),...page.messages]};
}

export function historyRefresh(refresh, loadMessages, currentRoom, onError) {
  let pending=false, bootstrap=false, room, snapshot;
  function schedule(event, terminal) {
    if (event.roomId === currentRoom.current) room=event.roomId;
    if (terminal) bootstrap=true;
    if (pending) return;
    pending=true;
    Promise.resolve().then(()=>{
      pending=false;
      const activeRoom = room && currentRoom.current===room ? room : undefined;
      const page = activeRoom && loadMessages().catch(onError);
      const state = bootstrap && refresh().catch(onError);
      // An IPC burst can span frames even when all messages were committed
      // before the first query. Reuse only the overlap of the two responses.
      snapshot = page && state ? {
        roomId:activeRoom,
        covered:Promise.all([page,state]).then(([result,data])=>{
          const through = data?.roomSummaries?.find(row=>row.roomId===activeRoom)?.seq;
          if (!Number.isSafeInteger(through) || !result?.messages || !data.activeRuns) return;
          const running = new Set(data.activeRuns.map(run=>run.runId));
          return new Map(result.messages.filter(row=>row.seq<=through && row.runId && !running.has(row.runId))
            .map(row=>[row.messageId,row.runId]));
        }),
      } : undefined;
      room=undefined;
      bootstrap=false;
    });
  }
  return (event,terminal)=>{
    if (terminal && event.status==='committed' && event.messageId && event.runId &&
        snapshot && snapshot.roomId===event.roomId && event.roomId===currentRoom.current) {
      void snapshot.covered.then(ids=>{
        if (ids?.get(event.messageId)!==event.runId) schedule(event,true);
      });
    } else schedule(event,terminal);
  };
}
