import * as React from "react";
import { cn } from "./utils.js";

const Input = React.forwardRef(function Input({ className, type = "text", ...props }, ref) {
  return <input ref={ref} type={type} data-slot="input" className={cn("ui-input", className)} {...props} />;
});
Input.displayName = "Input";

export { Input };
