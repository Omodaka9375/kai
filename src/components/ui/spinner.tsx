import { cn } from "@/lib/utils";
import Loading03Icon from "@hugeicons/core-free-icons/Loading03Icon";
import { HugeiconsIcon } from "@hugeicons/react";

import { useT } from "@/modules/theme/locales";
function Spinner({ className, ...props }: React.ComponentProps<"svg">) {
  const tr = useT();
  return (
    <HugeiconsIcon
      icon={Loading03Icon}
      // @ts-ignore
      strokeWidth={2}
      role="status"
      aria-label={tr("Loading")}
      className={cn("size-4 animate-spin", className)}
      {...props}
    />
  );
}

export { Spinner };
