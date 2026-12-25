// Anchor the flight to the actual stamp and envelope so it works with zoom,
// different font metrics, and both the stacked and two-column layouts.
type Point = [number, number];
type Curve = [Point, Point, Point, Point];
type ScrollClock = new (options: { source: Element }) => AnimationTimeline;

function point([a, b, c, d]: Curve, t: number): Point {
  const u = 1 - t;
  const axis = (k: number) => u ** 3 * a[k] + 3 * u ** 2 * t * b[k] + 3 * u * t ** 2 * c[k] + t ** 3 * d[k];
  return [axis(0), axis(1)];
}

function flightKeys(start: DOMRect, end: DOMRect, width: number, top: number, finish: number) {
  const x = start.left + start.width / 2;
  const dx = end.left + end.width / 2 - x;
  const dy = end.top + end.height * .69 - start.top - start.height / 2;
  const narrow = Math.abs(dx) < start.width;
  const turn = narrow ? width - x - Math.max(16, start.width * .37) : Math.min(width - x - start.width * .68, 410);
  const lift = narrow ? Math.min(132, dy * .14) : Math.min(360, dy * .34, (start.top + top) * 1.1);
  // On a phone, bank along the outside edge, clear of the heading and login.
  const bend = dy * (narrow ? .69 : .43);
  const reach = narrow ? turn : (dx + turn) * .5;
  const sweep = narrow ? 0 : (turn - dx) * .22;
  const curves: Curve[] = [
    [[0, 0], [turn * .42, -turn * .178], [turn * .9, -lift], [turn, dy * .06]],
    [[turn, dy * .06], [turn, dy * .23], [reach + sweep, bend - dy * .12], [reach, bend]],
    [[reach, bend], [reach - sweep, bend + dy * .12], [dx, dy * .79], [dx, dy]],
  ];
  const stops = narrow ? [0, .19, .67, 1] : [0, .24, .57, 1];
  const keys: Keyframe[] = [];
  const trail: { offset: number; transform: string; opacity: number }[] = [];
  curves.forEach((curve, segment) => {
    for (let i = segment ? 1 : 0; i <= 24; i++) {
      const t = i / 24;
      const [px, py] = point(curve, t);
      const [nx, ny] = point(curve, t + .001);
      const heading = Math.atan2(ny - py, nx - px) * 180 / Math.PI;
      const p = stops[segment] + (stops[segment + 1] - stops[segment]) * t;
      const bank = 38 + 28 * Math.sin(3 * Math.PI * p);
      const scale = narrow
        ? 1 - .34 * Math.min(1, p * 3.4) + .21 * Math.sin(Math.PI * Math.min(1, p * 5)) ** 2
        : 1 + .42 * Math.sin(Math.PI * p) - .52 * p ** 3;
      const move = `translate3d(${px}px,${py}px,0) rotate(${heading}deg)`;
      keys.push({ offset: p * finish, transform: `${move} rotateX(${bank}deg) scale(${scale})` });
      trail.push({ offset: p * finish, transform: move, opacity: Math.min(1, 12 * p, 10 * (1 - p)) });
    }
  });
  return { keys, trail };
}

export function connectFlight(root: HTMLElement) {
  const motion = matchMedia('(prefers-reduced-motion: no-preference)');
  const plane = root.querySelector<HTMLElement>('.fl-plane')!;
  const launch = root.querySelector<HTMLElement>('.fl-launch')!;
  const envelope = root.querySelector<HTMLElement>('.fl-envelope')!;
  const cards = [...root.querySelectorAll<HTMLElement>('.fl-features li')];
  const Clock = (window as Window & { ScrollTimeline?: ScrollClock }).ScrollTimeline;
  const timeline = Clock && new Clock({ source: document.documentElement });
  const animations: Animation[] = [];
  let range = 0;
  let frame = 0;

  function animate(node: Element, keys: Keyframe[]) {
    // Avoid implicit interpolation back to the stylesheet outside the segment.
    if (keys[0].offset !== 0) keys.unshift({ ...keys[0], offset: 0 });
    if (keys.at(-1)?.offset !== 1) keys.push({ ...keys.at(-1), offset: 1 });
    const animation = node.animate(keys, timeline ? { timeline, fill: 'both' } : { duration: 1, fill: 'both' });
    if (!timeline) animation.pause();
    animations.push(animation);
  }

  function seek() {
    frame = 0;
    const progress = Math.max(0, Math.min(1, window.scrollY / range));
    for (const animation of animations) animation.currentTime = progress;
  }
  function onScroll() {
    if (!frame) frame = requestAnimationFrame(seek);
  }
  function onViewportChange() {
    range = document.documentElement.scrollHeight - document.documentElement.clientHeight;
    if (range > 0 && animations.length) onScroll();
  }
  function reset() {
    window.removeEventListener('scroll', onScroll);
    cancelAnimationFrame(frame);
    frame = 0;
    for (const animation of animations) animation.cancel();
    animations.length = 0;
  }
  function layout() {
    reset();
    if (!motion.matches || !plane.animate) return;
    const { clientHeight, clientWidth, scrollHeight } = document.documentElement;
    range = scrollHeight - clientHeight;
    if (range <= 0) return;
    const start = launch.getBoundingClientRect();
    const end = envelope.getBoundingClientRect();
    const top = window.scrollY;
    const rows = cards.map(card => card.getBoundingClientRect().top + top);
    const finish = Math.min(.83, Math.max(.48, (end.top + top + end.height / 2 - clientHeight * .36) / range));

    const { keys, trail } = flightKeys(start, end, clientWidth, top, finish);
    animate(plane, keys);
    // Echo the path with a few short, fading dashes, without repainting a page-sized SVG.
    root.querySelectorAll('.fl-trace').forEach((dash, index) => {
      animate(dash, trail.map(({ offset, transform, opacity }) => ({
        offset: offset + (index + 1) * .012, transform,
        opacity: opacity * (.64 - index * .06),
      })));
    });
    // The lid passes through edge-on before the outer face takes over.
    const hinge = finish + .07;
    animate(root.querySelector('.fl-liner')!, [
      { offset: finish, transform: 'rotateX(180deg)' },
      { offset: hinge, transform: 'rotateX(90deg)' },
    ]);
    animate(root.querySelector('.fl-lid')!, [
      { offset: 0, transform: 'rotateX(90deg)' },
      { offset: hinge, transform: 'rotateX(90deg)', easing: 'cubic-bezier(.2,.65,.28,1)' },
      { offset: finish + .15, transform: 'rotateX(0deg)' },
    ]);
    animate(root.querySelector('.fl-seal')!, [
      { offset: hinge, opacity: 0, transform: 'scale(1.35)' },
      { offset: finish + .13, opacity: 1, transform: 'scale(1)' },
    ]);
    cards.forEach((card, index) => {
      const until = Math.min(.98, Math.max(.2, (rows[index] - clientHeight * .66) / range));
      animate(card, [
        { offset: Math.max(0, until - .27), opacity: 0, transform: 'translateY(40px)' },
        { offset: until, opacity: 1, transform: 'translateY(0)' },
      ]);
    });

    // Older browsers scrub the same keyframes. No layout reads or React state
    // updates during scrolling, and nothing runs while the page is still.
    if (!timeline) {
      window.addEventListener('scroll', onScroll, { passive: true });
      seek();
    }
  }
  const resize = new ResizeObserver(layout);
  resize.observe(root);
  motion.addEventListener('change', layout);
  // The layout uses svh. Transient browser bars should not rebuild the flight.
  if (!timeline) window.addEventListener('resize', onViewportChange);
  return () => {
    reset();
    resize.disconnect();
    motion.removeEventListener('change', layout);
    window.removeEventListener('resize', onViewportChange);
  };
}
