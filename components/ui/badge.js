"use client";

import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva } from "class-variance-authority";
import { cn } from "./utils.js";

const badgeVariants = cva("ui-badge", {
  variants: {
    variant: {
      default: "ui-badge--neutral",
      neutral: "ui-badge--neutral",
      info: "ui-badge--info",
      ok: "ui-badge--ok",
      warn: "ui-badge--warn",
      err: "ui-badge--err",
      accent: "ui-badge--accent",
      outline: "ui-badge--outline",
    },
  },
  defaultVariants: {
    variant: "default",
  },
});

const Badge = React.forwardRef(function Badge(
  { className, variant, pulsing = false, dot = false, asChild = false, children, ...props },
  ref,
) {
  const Comp = asChild ? Slot : "span";
  return (
    <Comp
      ref={ref}
      data-slot="badge"
      className={cn(badgeVariants({ variant }), pulsing && "is-pulsing", className)}
      {...props}
    >
      {dot || pulsing ? <span className="ui-badge-dot" aria-hidden="true" /> : null}
      {children}
    </Comp>
  );
});

Badge.displayName = "Badge";

export { Badge, badgeVariants };
