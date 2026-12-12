import { useLayoutEffect, useRef } from "react";

// Keep the panel mounted so focus, table headers and background refreshes stay stable.
export function useSwitchMotion<T extends HTMLElement>(
  selection: string | null,
) {
  const ref = useRef<T>(null);
  const previous = useRef(selection);

  useLayoutEffect(() => {
    const from = previous.current;
    previous.current = selection;
    const panel = ref.current;
    if (!panel || from === null || selection === null || from === selection)
      return;

    panel.scrollTop = 0;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const animation = panel.animate(
      [
        { opacity: 0.55, transform: "translateY(3px)" },
        { opacity: 1, transform: "translateY(0)" },
      ],
      { duration: 180, easing: "cubic-bezier(.2, .8, .2, 1)" },
    );
    return () => animation.cancel();
  }, [selection]);

  return ref;
}
