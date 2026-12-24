import { assertTrustedSender } from './ipc-router.mjs';

export function installMeetingPermissions(contents, trust, capture, desktopCapturer) {
  const session = contents.session;
  function trusted(sender, frame = contents.mainFrame) {
    if (sender !== contents || frame !== contents.mainFrame) return false;
    try { assertTrustedSender({sender,senderFrame:frame},trust); return true; }
    catch { return false; }
  }
  const allowed = (sender, permission) => capture.web && trusted(sender) &&
    ((permission === 'media' && capture.allows('local')) ||
     (permission === 'display-capture' && capture.allows('remote')));
  session.setPermissionCheckHandler((sender, permission, origin, details) =>
    Boolean(allowed(sender,permission) && (permission === 'display-capture' || details.mediaType !== 'video')));
  session.setPermissionRequestHandler((sender, permission, callback, details) =>
    callback(Boolean(allowed(sender,permission) && details.isMainFrame &&
      (permission === 'display-capture' || (details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio')))));
  if (capture.web) {
    contents.on('render-process-gone', () => capture.close());
    contents.on('did-start-loading', () => capture.close());
    contents.on('destroyed', () => capture.close());
    if (capture.platform === 'win32') session.setDisplayMediaRequestHandler(async (request, callback) => {
      const valid = () => !contents.isDestroyed() && request.frame && request.audioRequested &&
        trusted(contents,request.frame) && capture.allows('remote');
      let video;
      if (valid()) {
        try {
          [video] = await desktopCapturer.getSources({types:['screen'],thumbnailSize:{width:0,height:0}});
        } catch { /* No screen available. */ }
      }
      if (!request.frame || contents.isDestroyed()) return;
      callback(video && valid() ? {video, audio:'loopback'} : {});
    });
  }
}
