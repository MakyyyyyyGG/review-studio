import * as React from "react";
import { cn } from "./utils.js";

const Card = React.forwardRef(function Card({ className, ...props }, ref) {
  return <div ref={ref} data-slot="card" className={cn("ui-card", className)} {...props} />;
});
Card.displayName = "Card";

const CardHeader = React.forwardRef(function CardHeader({ className, ...props }, ref) {
  return <div ref={ref} data-slot="card-header" className={cn("ui-card-header", className)} {...props} />;
});
CardHeader.displayName = "CardHeader";

const CardTitle = React.forwardRef(function CardTitle({ className, ...props }, ref) {
  return <h2 ref={ref} data-slot="card-title" className={cn("ui-card-title", className)} {...props} />;
});
CardTitle.displayName = "CardTitle";

const CardDescription = React.forwardRef(function CardDescription({ className, ...props }, ref) {
  return <p ref={ref} data-slot="card-description" className={cn("ui-card-description", className)} {...props} />;
});
CardDescription.displayName = "CardDescription";

const CardAction = React.forwardRef(function CardAction({ className, ...props }, ref) {
  return <div ref={ref} data-slot="card-action" className={cn("ui-card-action", className)} {...props} />;
});
CardAction.displayName = "CardAction";

const CardContent = React.forwardRef(function CardContent({ className, ...props }, ref) {
  return <div ref={ref} data-slot="card-content" className={cn("ui-card-content", className)} {...props} />;
});
CardContent.displayName = "CardContent";

const CardFooter = React.forwardRef(function CardFooter({ className, ...props }, ref) {
  return <div ref={ref} data-slot="card-footer" className={cn("ui-card-footer", className)} {...props} />;
});
CardFooter.displayName = "CardFooter";

export { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle };
