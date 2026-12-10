import { useLayoutEffect, useRef } from "react";
import type { AppPage } from "../types";

export default function NavigationIndicator({ page }: { page: AppPage }) {
  const ref = useRef<HTMLSpanElement>(null);
  const movement = useRef<Animation | null>(null);

  useLayoutEffect(() => {
    const indicator = ref.current;
    const nav = indicator?.parentElement;
    const selected = nav?.querySelector<HTMLButtonElement>(
      'button[aria-current="page"]',
    );
    if (!indicator || !nav || !selected) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const place = (animate: boolean) => {
      // Layout offsets stay fixed while the pressed button scales down.
      const transform = `translateX(${selected.offsetLeft}px)`;
      const width = `${selected.offsetWidth}px`;
      const style = indicator.style;
      if (style.transform === transform && style.width === width) return;

      // A second click starts from the currently painted position and width.
      const current = getComputedStyle(indicator);
      const from = { transform: current.transform, width: current.width };
      const glide = animate && style.width !== "" && !reducedMotion.matches;
      movement.current?.cancel();
      Object.assign(style, { transform, width });
      if (glide) {
        movement.current = indicator.animate([from, { transform, width }], {
          duration: 280,
          easing: "cubic-bezier(.2, .8, .2, 1)",
        });
      }
    };

    place(true);
    const observer = new ResizeObserver(() => place(false));
    observer.observe(nav);
    nav
      .querySelectorAll("button")
      .forEach((button) => observer.observe(button));
    return () => observer.disconnect();
  }, [page]);

  return (
    <span
      className="navigation-indicator"
      data-visible={page !== "settings"}
      ref={ref}
      aria-hidden="true"
    />
  );
}
