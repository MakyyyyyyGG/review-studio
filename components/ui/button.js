"use client";

import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva } from "class-variance-authority";
import { cn } from "./utils.js";

const buttonVariants = cva("ui-btn", {
  variants: {
    variant: {
      default: "ui-btn--default",
      primary: "ui-btn--primary",
      success: "ui-btn--success",
      secondary: "ui-btn--secondary",
      outline: "ui-btn--outline",
      ghost: "ui-btn--ghost",
      destructive: "ui-btn--destructive",
    },
    size: {
      default: "ui-btn--md",
      sm: "ui-btn--sm",
      lg: "ui-btn--lg",
      icon: "ui-btn--icon",
    },
  },
  defaultVariants: {
    variant: "default",
    size: "default",
  },
});

const Button = React.forwardRef(function Button(
  { className, variant, size, asChild = false, type, ...props },
  ref,
) {
  const Comp = asChild ? Slot : "button";
  return (
    <Comp
      ref={ref}
      data-slot="button"
      type={asChild ? undefined : (type ?? "button")}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
});

Button.displayName = "Button";

export { Button, buttonVariants };
