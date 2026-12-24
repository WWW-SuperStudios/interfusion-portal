/** Names of files that hold a secret as a rule. It stands alone, so a small program can have it. */
const SECRET_NAMES =
  /^(?:\.env(?:\..+)?|\.envrc|\.?netrc|_netrc|\.npmrc|\.pypirc|\.pgpass|\.my\.cnf|\.htpasswd|\.git-credentials|\.credentials(?:\..+)?|credentials(?:\..+)?|secrets?(?:\.(?:json|ya?ml|toml|txt|env|ini))?|auth\.json|service[-_]?account.*\.json|client[-_]secret.*\.json|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|.+\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|p8|mobileprovision)|\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.azure)$/i;
const SECRET_SAMPLES = /^\.env\.(?:example|sample|template|dist)$/i;

/** Whether any part of a path is named as a secret usually is. Such a file never travels. */
export const looksLikeSecret = (path: string) =>
  path.split("/").some((name) => SECRET_NAMES.test(name) && !SECRET_SAMPLES.test(name));
