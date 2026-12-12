import type { ReactNode } from "react";

export default function PageHeading({
  title,
  actions,
}: {
  title: string;
  actions?: ReactNode;
}) {
  return (
    <header className="page-heading">
      <h1>{title}</h1>
      {actions ? <div className="toolbar">{actions}</div> : null}
    </header>
  );
}
