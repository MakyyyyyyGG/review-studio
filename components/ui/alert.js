import * as React from "react";
import { cva } from "class-variance-authority";
import { cn } from "./utils.js";

const alertVariants = cva("ui-alert", {
  variants: {
    variant: {
      default: "ui-alert--info",
      info: "ui-alert--info",
      destructive: "ui-alert--err",
      warning: "ui-alert--warn",
      success: "ui-alert--ok",
    },
  },
  defaultVariants: {
    variant: "default",
  },
});

const Alert = React.forwardRef(function Alert({ className, variant, ...props }, ref) {
  return <div ref={ref} data-slot="alert" className={cn(alertVariants({ variant }), className)} {...props} />;
});
Alert.displayName = "Alert";

const AlertTitle = React.forwardRef(function AlertTitle({ className, ...props }, ref) {
  return <div ref={ref} data-slot="alert-title" className={cn("ui-alert-title", className)} {...props} />;
});
AlertTitle.displayName = "AlertTitle";

const AlertDescription = React.forwardRef(function AlertDescription({ className, ...props }, ref) {
  return (
    <div ref={ref} data-slot="alert-description" className={cn("ui-alert-description", className)} {...props} />
  );
});
AlertDescription.displayName = "AlertDescription";

export { Alert, AlertDescription, AlertTitle, alertVariants };
