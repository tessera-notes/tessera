// tessera://invite links handed to the app by the system. They hold a
// secret: never log them, and keep none longer than needed.

const isInvite = (url: string | null | undefined): url is string => !!url && url.startsWith("tessera://invite");

/** Pass on invite links from the two ways a mobile shell reports them: the
 * link the app was launched with (`launch`, once) and links opened while it
 * runs (`open`). A cold start can report the launch link both ways, so the
 * launch link is matched against the first open only, and only while that
 * twin can still come (`windowMs`); the same link opened again later is
 * passed on again. */
export function launchLinkPair(cb: (url: string) => void, windowMs = 3000) {
  let launchSeen = false;
  let openSeen = false;
  /** The first of the pair, until its twin came or can no longer come. */
  let held: { from: "launch" | "open"; url: string } | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const forget = () => {
    held = null;
    clearTimeout(timer);
  };
  const hold = (from: "launch" | "open", url: string) => {
    held = { from, url };
    timer = setTimeout(forget, windowMs);
  };
  /** Whether `url` is the twin of the held link from the other side. */
  const twin = (from: "launch" | "open", url: string | null) => {
    const h = held;
    if (!h || h.from === from) return false;
    forget();
    return h.url === url;
  };
  return {
    launch(raw: string | null | undefined) {
      if (launchSeen) return;
      launchSeen = true;
      const url = isInvite(raw) ? raw : null;
      if (twin("launch", url) || !url) return;
      if (!openSeen) hold("launch", url);
      cb(url);
    },
    open(raw: string | null | undefined) {
      const url = isInvite(raw) ? raw : null;
      if (!openSeen) {
        openSeen = true;
        if (twin("open", url)) return;
        if (!launchSeen && url) hold("open", url);
      }
      if (url) cb(url);
    },
  };
}
