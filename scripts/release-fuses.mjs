import { pathToFileURL } from 'node:url';
import { flipFuses, FuseVersion, FuseV1Options as F, getCurrentFuseWire, FuseState } from '@electron/fuses';
export async function harden(executable, verifyOnly=false) {
  const options = {
    [F.RunAsNode]:true, // fork, execFile and synchronous file commits require this
    [F.EnableNodeOptionsEnvironmentVariable]:false,
    [F.EnableNodeCliInspectArguments]:false,
    [F.OnlyLoadAppFromAsar]:true,
    [F.EnableEmbeddedAsarIntegrityValidation]:true,
  };
  if (!verifyOnly) await flipFuses(executable,{version:FuseVersion.V1,...options});
  const actual = await getCurrentFuseWire(executable);
  for (const [id,value] of Object.entries(options)) {
    if (actual[id] !== (value ? FuseState.ENABLE : FuseState.DISABLE)) throw Error('Fuse mismatch '+F[id]);
    console.log(F[id],value);
  }
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) await harden(process.argv[2],true);
