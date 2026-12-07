import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useGT } from "gt-react";
import { Loader2Icon, SquareIcon, Volume2Icon } from "lucide-react";
import { memo, useRef } from "react";

import { toggleNarrateMessage, useTtsPlaybackState } from "~/speech/ttsPlayer";
import { usePreparedConnection } from "~/state/session";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { anchoredToastManager } from "../ui/toast";

export const MessageNarrateButton = memo(function MessageNarrateButton({
  messageId,
  text,
  environmentId,
  size = "xs",
  variant = "ghost",
  className,
}: {
  messageId: string;
  text: string;
  environmentId: EnvironmentId | null;
  size?: "xs" | "icon-xs";
  variant?: "outline" | "ghost";
  className?: string;
}) {
  const gt = useGT();
  const ref = useRef<HTMLButtonElement>(null);
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const status = useTtsPlaybackState(messageId);

  if (!text.trim() || !prepared) {
    return null;
  }

  const label =
    status === "playing"
      ? gt`Stop narration`
      : status === "loading"
        ? gt`Generating audio…`
        : gt`Narrate message`;

  return (
    <SharedTooltipTrigger
      render={
        <Button
          aria-label={label}
          aria-pressed={status !== "idle"}
          onClick={() => {
            void toggleNarrateMessage({
              messageId,
              prepared,
              text,
              onError: (description) => {
                if (!ref.current) return;
                anchoredToastManager.add({
                  type: "error",
                  positionerProps: { anchor: ref.current },
                  title: gt`Narration failed`,
                  description,
                });
              },
            });
          }}
          ref={ref}
          type="button"
          size={size}
          variant={variant === "ghost" ? "ghost-muted" : variant}
          className={className}
        />
      }
      label={<p>{label}</p>}
    >
      {status === "loading" ? (
        <Loader2Icon className="size-3 animate-spin text-primary" />
      ) : status === "playing" ? (
        <SquareIcon className="size-3 fill-current text-primary" />
      ) : (
        <Volume2Icon className="size-3" />
      )}
    </SharedTooltipTrigger>
  );
});
