const API = "https://api.github.com";
const PROFILES = "https://github.com";
const PICTURES = "https://avatars.githubusercontent.com";
const PIXELS = "64";

/**
 * Where GitHub serves the picture at `url` at the size a line of text needs, or null when it isn't
 * GitHub's. With another API address set, only that one counts as GitHub.
 */
export const addressOf = (apiUrl: string, url: string) => {
  const address = URL.parse(url);
  const api = URL.parse(apiUrl)?.origin;
  if (address === null) return null;
  if (!(api === API ? [PICTURES, PROFILES] : [api]).includes(address.origin)) return null;
  address.searchParams.set(address.origin === PROFILES ? "size" : "s", PIXELS);
  return address.href;
};
