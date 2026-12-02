import * as React from "react";
import { cn } from "./utils.js";

const Label = React.forwardRef(function Label({ className, ...props }, ref) {
  return <label ref={ref} data-slot="label" className={cn("ui-label", className)} {...props} />;
});
Label.displayName = "Label";

export { Label };
