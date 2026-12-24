/** Where Portal's own releases are, and the line that sets up a computer with one. */

const SOURCE = "https://github.com/WWW-SuperStudios/interfusion-portal";
const PUBLISHED = `${SOURCE}/releases/latest/download`;
/** Where the files of a release are: published, or an address or folder with the same files before they are. */
export const releases = (): string =>
  // Whoever tries an unpublished release says where it is, in the same shell as the script.
  process.env["INTERFUSION_PORTAL_RELEASES"]?.replace(/\/$/, "") ?? PUBLISHED;

/** The one line for each way in. All of them run the same script with the same words. */
export function linesFor(words: string) {
  const from = releases();
  return {
    unix: `curl -fsSL ${from}/portal.sh | sh -s -- ${words}`,
    // `iex` gives a script no words of its own, so it is made a block that takes them.
    windows: `& ([scriptblock]::Create((irm ${from}/portal.ps1))) ${words}`,
    npm: `npx interfusion portal ${words}`,
    brew: `brew install www-superstudios/tap/interfusion-portal && interfusion-portal ${words}`,
    // Winget takes only programs, no scripts, so it is no way in.
    scoop: `scoop install ${from}/interfusion-portal.json; interfusion-portal ${words}`,
    source: `git clone ${SOURCE} && (cd interfusion-portal/program && npm ci && node scripts/release.ts ../release) && INTERFUSION_PORTAL_RELEASES="$PWD/interfusion-portal/release" sh interfusion-portal/release/portal.sh ${words}`,
    portal: `interfusion-portal join ${words}`,
  };
}
