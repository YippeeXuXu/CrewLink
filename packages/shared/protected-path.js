// Apply the same boundary to the selected project root, all relative paths
// and directory walks. A blocked entry must not cause a recursive scan.
export const protectedName = /^(?:\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.config\/gcloud|keychains?|.*\.keychain(?:-db)?|\.env(?:\..*)?|secrets?(?:\.json)?|.*\.kdbx?|\.password-store|1password|bitwarden|credentials(?:\.json)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:p12|pfx|pem|key))$/iu;

export function isProtectedPath(path) {
  const parts = path.normalize('NFKC').split(/[\\/]/u);
  return parts.some((name, index) => protectedName.test(name) || (index && protectedName.test(parts[index - 1] + '/' + name)));
}
