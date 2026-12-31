import type { ComponentPropsWithRef } from "react";

type ButtonProps = ComponentPropsWithRef<"button"> & {
  variant?: "plain" | "primary" | "secondary" | "icon" | "accent" | "danger" | "segment";
  size?: "compact" | "standard" | "large";
};

export default function Button({ variant = "plain", size, ...props }: ButtonProps) {
  return <button {...props} data-ui-button={variant} data-ui-size={size} />;
}
