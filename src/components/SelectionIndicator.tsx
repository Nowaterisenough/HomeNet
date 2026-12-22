import { useLayoutEffect, useRef } from "react";

export default function SelectionIndicator({
  selectedIndex,
  vertical = false,
}: {
  selectedIndex: number;
  vertical?: boolean;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const movement = useRef<Animation | null>(null);

  useLayoutEffect(() => {
    const indicator = ref.current;
    const group = indicator?.parentElement;
    if (!indicator || !group) return;
    const options = group.querySelectorAll<HTMLElement>(
      ":scope > button, :scope > label",
    );
    const selected = options[selectedIndex];
    if (!selected) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const place = (animate: boolean) => {
      // Layout offsets stay fixed while the pressed button scales down.
      const transform = vertical
        ? `translateY(${selected.offsetTop}px)`
        : `translateX(${selected.offsetLeft}px)`;
      const dimension = vertical ? "height" : "width";
      const size = `${vertical ? selected.offsetHeight : selected.offsetWidth}px`;
      const style = indicator.style;
      if (style.transform === transform && style[dimension] === size) return;

      // A second click starts from the currently painted position and size.
      const current = getComputedStyle(indicator);
      const from = {
        transform: current.transform,
        [dimension]: current[dimension],
      };
      const glide =
        animate && style[dimension] !== "" && !reducedMotion.matches;
      movement.current?.cancel();
      const to = { transform, [dimension]: size };
      Object.assign(style, to);
      if (glide) {
        movement.current = indicator.animate([from, to], {
          duration: 280,
          easing: "cubic-bezier(.2, .8, .2, 1)",
        });
      }
    };

    place(true);
    const observer = new ResizeObserver(() => place(false));
    observer.observe(group);
    options.forEach((option) => observer.observe(option));
    return () => observer.disconnect();
  }, [selectedIndex, vertical]);

  return (
    <span
      className="selection-indicator"
      data-visible={selectedIndex >= 0}
      ref={ref}
      aria-hidden="true"
    />
  );
}
