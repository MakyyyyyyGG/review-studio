import * as React from "react";
import { cn } from "./utils.js";

const Textarea = React.forwardRef(function Textarea({ className, ...props }, ref) {
  return <textarea ref={ref} data-slot="textarea" className={cn("ui-textarea", className)} {...props} />;
});
Textarea.displayName = "Textarea";

export { Textarea };
