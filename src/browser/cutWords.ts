/**
 * A function for the page, as text. A page that may not scroll sideways
 * (`overflow-x: hidden` or `clip` on the body) is never wider than the screen:
 * it cuts off what does not fit. This gives up to three pieces of text that run
 * over the edge of a screen this wide, and brings the first one into sight.
 * Text that a box of its own scrolls or shortens is fine, and so is what lies
 * wholly outside, such as a closed menu.
 */
export const CUT_WORDS = String.raw`function(width) {
  if (!document.body) return [];
  const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  const cut = [];
  for (let node = texts.nextNode(); node && cut.length < 3; node = texts.nextNode()) {
    const owner = node.parentElement;
    if (!owner || !node.data.trim() || owner.closest('[aria-hidden="true"], script, style, noscript')) continue;
    if (owner.checkVisibility && !owner.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    range.selectNodeContents(node);
    const over = Array.from(range.getClientRects()).some((box) => box.width > 1 && ((box.right > width + 1 && box.left < width) || (box.left < -1 && box.right > 0)));
    if (!over) continue;
    let kept = false;
    for (let up = owner; up && up !== document.body && !kept; up = up.parentElement) {
      const box = up.getBoundingClientRect();
      kept = getComputedStyle(up).overflowX !== "visible" && box.right <= width + 1 && box.left >= -1;
    }
    if (kept) continue;
    if (!cut.length) owner.scrollIntoView({ block: "center", inline: "nearest" });
    cut.push(node.data.trim().replace(/\s+/gu, " ").slice(0, 60));
  }
  return cut;
}`;
