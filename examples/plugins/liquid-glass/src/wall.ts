/**
 * What the glass floats over: a blurred, ever-changing wallpaper behind the whole app. Glass
 * only looks like glass with something to bend, and on flat black it was just grey capsules.
 *
 * It's a sibling of the app, not an ancestor, so its `filter` doesn't stop the glass's
 * `backdrop-filter` from seeing it. Two art layers crossfade when the song changes.
 */

let wall: HTMLElement | null = null;
let layers: HTMLElement[] = [];
let front = 0;
let shown: string | null = null;

export function mountWall() {
  if (wall) return;
  wall = document.createElement("div");
  wall.className = "lg-wall";
  wall.setAttribute("aria-hidden", "true");
  layers = [0, 1].map(() => {
    const layer = document.createElement("div");
    layer.className = "lg-wall-art";
    wall!.append(layer);
    return layer;
  });
  document.body.prepend(wall);
}

export function unmountWall() {
  wall?.remove();
  wall = null;
  layers = [];
  shown = null;
}

/** Show this artwork, or just the gradient under it when there's none. */
export function setWallArt(url: string | null) {
  if (!wall || url === shown) return;
  shown = url;
  const next = layers[1 - front];
  if (url) next.style.backgroundImage = `url(${JSON.stringify(url)})`;
  next.classList.toggle("is-on", Boolean(url));
  layers[front].classList.remove("is-on");
  front = 1 - front;
}
