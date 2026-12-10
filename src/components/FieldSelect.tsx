import { useEffect, useId, useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { isOutsidePopoverInteraction } from "../utils/popover";

interface FieldSelectProps {
  label: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}

export default function FieldSelect({
  label,
  options,
  value,
  onChange,
  disabled,
}: FieldSelectProps) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<number | null>(null);
  const open = active !== null && !disabled;
  const selected = options.findIndex((option) => option.value === value);

  function choose(index: number) {
    onChange(options[index].value);
    setActive(null);
  }

  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (isOutsidePopoverInteraction(event, trigger.current, popup.current))
        setActive(null);
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  return (
    <div className="field-label field-select">
      <label id={`${id}-label`} htmlFor={id}>
        {label}
      </label>
      <button
        id={id}
        ref={trigger}
        type="button"
        className="field-select-trigger"
        role="combobox"
        aria-labelledby={`${id}-label`}
        aria-expanded={open}
        aria-controls={`${id}-options`}
        aria-activedescendant={open ? `${id}-${active}` : undefined}
        disabled={disabled}
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          setActive(open ? null : Math.max(0, selected));
        }}
        onBlur={() => setActive(null)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && open) {
            event.preventDefault();
            event.stopPropagation();
            setActive(null);
          } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const step = event.key === "ArrowDown" ? 1 : -1;
            setActive(
              active === null
                ? Math.max(0, selected)
                : Math.max(0, Math.min(options.length - 1, active + step)),
            );
          } else if (open && (event.key === "Home" || event.key === "End")) {
            event.preventDefault();
            setActive(event.key === "Home" ? 0 : options.length - 1);
          } else if (
            open &&
            (event.key === "Enter" || event.key === " " || event.key === "Tab")
          ) {
            if (event.key !== "Tab") event.preventDefault();
            choose(active);
          }
        }}
      >
        <span>{options[selected]?.label ?? value}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      <div ref={popup} className="field-select-menu" hidden={!open}>
        <div className="field-select-title" aria-hidden="true">
          {label}
        </div>
        <div
          role="listbox"
          id={`${id}-options`}
          aria-labelledby={`${id}-label`}
        >
          {options.map((option, index) => (
            <div
              key={option.value}
              id={`${id}-${index}`}
              role="option"
              aria-selected={index === selected}
              className={index === active ? "is-active" : undefined}
              onPointerMove={() => setActive(index)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(index)}
            >
              <span>{index === selected && <Check size={14} />}</span>
              {option.label}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
