"use client";

import * as React from "react";
import * as SeparatorPrimitive from "@radix-ui/react-separator";
import { cn } from "./utils.js";

const Separator = React.forwardRef(function Separator(
  { className, orientation = "horizontal", decorative = true, ...props },
  ref,
) {
  return (
    <SeparatorPrimitive.Root
      ref={ref}
      data-slot="separator"
      decorative={decorative}
      orientation={orientation}
      className={cn(
        "ui-separator",
        orientation === "vertical" ? "ui-separator--vertical" : "ui-separator--horizontal",
        className,
      )}
      {...props}
    />
  );
});
Separator.displayName = "Separator";

export { Separator };
