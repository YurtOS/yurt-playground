/**
 * Which kind of device the page runs on. A phone's or tablet's home page
 * runs the shell only, restoring the tablet's snapshot (python alone, no
 * Jupyter). A tablet's Notebook and JupyterLab pages run Jupyter from the
 * desktop's snapshot, in a sandbox of their own with a 1 GiB kernel (a
 * desktop's has more: src/guest_memory_reservation.ts), and so do a phone's
 * ({@link notebookStart}).
 *
 * iPadOS Safari reports a Mac, at any width (a 13" iPad in landscape is
 * wider than many laptops). An iPad reports 5 touch points, a Mac 0
 * (1 under DevTools touch emulation), so more than one identifies it (#195).
 * iPhone Safari's "Request Desktop Website" sends the same Mac UA and touch
 * points, and lays out at 980 px; its screen still says phone. iOS reports
 * the portrait screen in either orientation: at most 440 px on an iPhone,
 * at least 744 on an iPad (#214).
 * Android Chrome's "Desktop site" sends a Linux desktop UA with
 * `userAgentData.mobile` false and lays out at 980 px, but its screen and
 * coarse pointer stay the phone's. Chrome's own phone/tablet line is a
 * smallest screen side of 600 dp (#216). An Android tablet in "Desktop
 * site", which Chrome turns on by default on large tablets, sends the same
 * override with a tablet's screen. Its `navigator.platform` is Chrome's
 * reduced Android value, "Linux armv81", whatever the UA override; Chrome
 * on a Linux PC or a Chromebook reports "Linux x86_64" (#217).
 */
export function deviceClass(): "phone" | "tablet" | "desktop" {
  const uaData = (navigator as { userAgentData?: { mobile?: boolean } })
    .userAgentData;
  const ua = navigator.userAgent;
  if (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) {
    return Math.min(screen.width, screen.height) < 600 ? "phone" : "tablet";
  }
  if (/iPad/.test(ua)) return "tablet";
  if (uaData?.mobile === true || /iPhone|iPod|Android.*Mobile/i.test(ua)) {
    return "phone";
  }
  const coarse = matchMedia("(pointer: coarse)").matches;
  if (coarse && Math.min(screen.width, screen.height) < 600) return "phone";
  if (
    /Android|Silk/i.test(ua) ||
    navigator.platform === "Linux armv81" ||
    (coarse && innerWidth < 900)
  ) return "tablet";
  return "desktop";
}

/** An iPhone, iPod or iPad, whatever its browser (each is WebKit): iPadOS, and
 * iPhone Safari's "Request Desktop Website", report a Mac with touch points
 * (deviceClass). */
export function appleMobile(
  nav: { userAgent: string; maxTouchPoints: number } = navigator,
): boolean {
  return /iPad|iPhone|iPod/.test(nav.userAgent) ||
    (/Macintosh/.test(nav.userAgent) && nav.maxTouchPoints > 1);
}

/** Whether the page is typed into with an on-screen keyboard: a coarse
 * pointer, or iOS. iPadOS reports a Mac with touch points (deviceClass), and
 * an iPad with a trackpad attached reports a fine pointer. */
export function touchDevice(): boolean {
  return matchMedia("(pointer: coarse)").matches || appleMobile();
}

/** A Firefox older than 150, or a Gecko browser built from one: their user
 * agent carries a `Firefox/` token. Firefox on iOS is WebKit and says
 * `FxiOS/` instead. The in-tab sandbox does not start there (the kernel's
 * workers never signal ready; tried on 141 and 146 to 149, while 150, 153
 * and 162 start), so the page sends it to unsupported.html. */
export function isOldFirefox(userAgent: string): boolean {
  const version = /\bFirefox\/(\d+)/.exec(userAgent)?.[1];
  return version !== undefined && Number(version) < 150;
}

/** Which kind of page this is: what it starts (the shell only on a phone
 * or tablet, Jupyter on a desktop) and which snapshot it restores
 * (src/snapshot_pin.ts SNAPSHOT_KINDS). `?platform=` says it in the
 * URL: the page writes its device's there when there is none, and a hand
 * written one overrides the device -- as far as the device can run it. */
export type Platform = "phone" | "tablet" | "desktop";

/** The snapshot a page on `platform` restores (src/snapshot_pin.ts
 * SNAPSHOT_KINDS): a desktop's own, with the Python set and Jupyter; on a
 * phone or tablet the tablet's, python alone. The Agent tab's own sandbox
 * restores the tablet's on every platform (src/page.ts). */
export function platformSnapshotKind(
  platform: Platform,
): "desktop" | "tablet" {
  return platform === "desktop" ? "desktop" : "tablet";
}

const PLATFORM_ALIASES: Record<string, Platform> = {
  phone: "phone",
  iphone: "phone",
  tablet: "tablet",
  ipad: "tablet",
  desktop: "desktop",
  mac: "desktop",
};

/** How much a platform asks of the device's memory. */
const PLATFORM_SIZE: Record<Platform, number> = {
  phone: 0,
  tablet: 1,
  desktop: 2,
};

/** `?platform=`'s value as a platform (case aside), or undefined. */
export function parsePlatform(value: string | null): Platform | undefined {
  return value === null ? undefined : PLATFORM_ALIASES[value.toLowerCase()];
}

/** The platform a page on `device` runs as, given `?platform=` (`asked`):
 *
 * - none: the device's own, and the URL gains it (`redirect`);
 * - one the device can run (its own, or a smaller one: a desktop trying
 *   the phone's page): that one;
 * - a bigger one than the device (the desktop's on a phone) or a value
 *   that is no platform: the device's own, with a `note` saying so. An
 *   asked platform is never written away from the URL.
 */
export function choosePlatform(
  device: Platform,
  asked: string | null,
): { platform: Platform; redirect: boolean; note?: string } {
  if (asked === null) return { platform: device, redirect: true };
  const platform = parsePlatform(asked);
  if (platform === undefined) {
    return {
      platform: device,
      redirect: false,
      note:
        `?platform=${asked} is not phone, tablet or desktop (or iphone, ipad, mac): this page runs as this ${device}`,
    };
  }
  if (PLATFORM_SIZE[platform] > PLATFORM_SIZE[device]) {
    return {
      platform: device,
      redirect: false,
      note:
        `This ${device} has too little memory for the ${platform} page, so it runs the ${device}'s instead`,
    };
  }
  return { platform, redirect: false };
}

/** `href` with `?platform=<platform>` added, every other parameter and the
 * fragment kept. */
export function withPlatform(href: string, platform: Platform): string {
  const url = new URL(href);
  url.searchParams.set("platform", platform);
  return url.href;
}

/** What a desktop page's sandbox is set up for: the Python set and the
 * Notebook (the default), or Go -- the go package with its standard
 * library already compiled, and no Python (src/snapshot_pin.ts, kind
 * `go`) -- or Rust, likewise (kind `rust`). `?env=go` says it in the URL; the start screen's choice writes
 * it there. */
export type Env = "python" | "go" | "playwright" | "rust";

/** The env a page running as `platform` takes, given `?env=` (`asked`).
 * Go is a desktop browser's only: its snapshot needs more memory than a
 * phone or tablet tab has, so there (and in the desktop app, whose
 * sandbox is native and installs what it likes) `?env=go` is Python's,
 * with a `note` saying so. So is it on a site that pins no Go snapshot
 * (`goPinned` false: a bookmark or a shared link from elsewhere), which
 * would otherwise boot an image with neither Go nor Python; and in a
 * capture (`capturing`), which makes its kind's snapshot whatever the
 * env (`?snapshot=capture-go` is Go's). `?env=rust` follows Go's rules
 * (`rustPinned`). */
export function chooseEnv(
  platform: Platform,
  asked: string | null,
  {
    nativeApp = false,
    goPinned = true,
    rustPinned = true,
    capturing = false,
    server = false,
  }: {
    nativeApp?: boolean;
    /** A self-hosted server's page, which offers no browser bridge. */
    server?: boolean;
    goPinned?: boolean;
    rustPinned?: boolean;
    capturing?: boolean;
  } = {},
): { env: Env; note?: string } {
  if (asked === null || asked.toLowerCase() === "python" || capturing) {
    return { env: "python" };
  }
  // Playwright in the sandbox drives this browser (src/playwright_demo.ts):
  // a desktop browser's, beside Python.
  if (asked.toLowerCase() === "playwright") {
    if (server) {
      return {
        env: "python",
        note: "Playwright is not offered here: this page sets up Python",
      };
    }
    return nativeApp || platform !== "desktop"
      ? {
        env: "python",
        note: `Playwright drives a desktop browser's tabs: this ${
          nativeApp ? "app" : platform
        } page sets up Python`,
      }
      : { env: "playwright" };
  }
  const wanted = asked.toLowerCase();
  if (wanted !== "go" && wanted !== "rust") {
    return {
      env: "python",
      note:
        `?env=${asked} is not python, go, rust or playwright: this page sets up Python`,
    };
  }
  const name = wanted === "go" ? "Go" : "Rust";
  if (nativeApp) {
    return {
      env: "python",
      note:
        `The desktop app's machine installs ${name} itself (sudo pkg install ${wanted})`,
    };
  }
  if (platform !== "desktop") {
    return {
      env: "python",
      note:
        `${name} is for desktop browsers only: a ${platform} tab has too little memory for it`,
    };
  }
  if (!(wanted === "go" ? goPinned : rustPinned)) {
    return {
      env: "python",
      note:
        `This site has no ${name} machine yet, so it sets up Python; sudo pkg install ${wanted} works in its terminal`,
    };
  }
  return { env: wanted };
}

/** `href` with `?env=<env>` set (Python's is the default: no parameter),
 * every other parameter and the fragment kept. */
export function withEnv(href: string, env: Env): string {
  const url = new URL(href);
  if (env === "python") url.searchParams.delete("env");
  else url.searchParams.set("env", env);
  return url.href;
}

/** `?memory=` (case aside): `512m` gives a phone's home page the smaller
 * kernel ({@link fullKernelMemory}), which leaves the tab's memory for more
 * programs; anything else, or none, changes nothing. */
export const MEMORY_PARAM = "memory";

/** `?memory=` in `href`, or null when it has none (or there is no URL). */
export function memoryParam(
  href: string | undefined = globalThis.location?.href,
): string | null {
  return href === undefined
    ? null
    : new URL(href).searchParams.get(MEMORY_PARAM);
}

/**
 * Whether the home page running as `platform` gives its kernel the kernel
 * host's default 1 GiB maximum or more (DESKTOP_KERNEL_MEMORY_BYTES). Every
 * device does (an iPhone ran Python and Jupyter beside a 1 GiB kernel, #572),
 * but a phone on `?memory=512m` (`asked`): its kernel takes the smaller
 * maximum (src/guest_memory_reservation.ts SMALL_CAP_KERNEL_MEMORY_BYTES),
 * which leaves room for more programs under a small cap. The Notebook pages
 * run a sandbox of their own with 1 GiB on every device
 * ({@link notebookStart}).
 */
export function fullKernelMemory(
  platform: Platform,
  asked: string | null | undefined,
): boolean {
  return platform !== "phone" || asked?.toLowerCase() !== "512m";
}

/**
 * What the Notebook and JupyterLab pages (src/lite_bridge.ts) ask the
 * coordinator for: the desktop's snapshot, which holds the Python set and the
 * Jupyter kernel, with no fallback to the image (installing them took a
 * minute or more on every visit, and on an iPad and an iPhone the install ran
 * the tab out of memory), and at least the 1 GiB default for the kernel. The
 * desktop app (`nativeApp`, whose sandbox is native) asks for none of it.
 */
export function notebookStart(nativeApp: boolean): {
  snapshot?: "restore";
  snapshotKind?: "desktop";
  snapshotRequired?: true;
  fullKernelMemory?: true;
} {
  if (nativeApp) return {};
  return {
    snapshot: "restore",
    snapshotKind: "desktop",
    snapshotRequired: true,
    fullKernelMemory: true,
  };
}

/** The platform a Notebook or JupyterLab page's kernel plans its memory
 * as (src/boot.ts plannedPlaygroundHostState): a desktop's, so its probe
 * does not wait to settle (#418), and otherwise none, as before -- those
 * pages restore the desktop's snapshot, so a phone's kernel keeps the
 * default maximum there rather than the small cap's. */
export function notebookPlanPlatform(device: Platform): Platform | undefined {
  return device === "desktop" ? "desktop" : undefined;
}
