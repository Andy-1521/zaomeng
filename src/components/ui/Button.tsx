import type { ComponentPropsWithRef } from "react";

type ButtonProps = ComponentPropsWithRef<"button"> & {
  variant?: "plain" | "primary" | "secondary" | "icon";
};

export default function Button({ variant = "plain", className, ...props }: ButtonProps) {
  return <button {...props} data-ui-button={variant} className={className} />;
}
