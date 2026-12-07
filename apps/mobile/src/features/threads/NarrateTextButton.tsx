import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useGT } from "gt-react-native";
import { memo } from "react";
import { ActivityIndicator, Pressable, type ColorValue } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { environmentSession } from "../../state/session";
import {
  toggleMobileNarrateMessage,
  useMobileTtsPlaybackState,
} from "../voice-input/ttsPlayer";

export const NarrateTextButton = memo(function NarrateTextButton(props: {
  readonly environmentId: EnvironmentId;
  readonly messageId: string;
  readonly text: string;
  readonly tintColor?: ColorValue;
  readonly activeTintColor?: ColorValue;
  readonly iconSize?: number;
  readonly buttonSize?: number;
}) {
  const gt = useGT();
  const prepared = Option.getOrNull(
    useAtomValue(environmentSession.preparedConnectionValueAtom(props.environmentId)),
  );
  const status = useMobileTtsPlaybackState(props.messageId);

  if (!props.text.trim() || !prepared) {
    return null;
  }

  const label =
    status === "playing"
      ? gt`Stop narration`
      : status === "loading"
        ? gt`Generating audio…`
        : gt`Narrate message`;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ busy: status === "loading", selected: status !== "idle" }}
      hitSlop={8}
      onPress={() => {
        void toggleMobileNarrateMessage({
          messageId: props.messageId,
          prepared,
          text: props.text,
          onError: (description) => {
            Dialog.alert(gt`Narration failed`, description);
          },
        });
      }}
      style={({ pressed }) => ({
        width: props.buttonSize ?? 30,
        height: props.buttonSize ?? 30,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: 9,
        opacity: pressed ? 0.52 : 1,
      })}
    >
      {status === "loading" ? (
        <ActivityIndicator size="small" color={props.activeTintColor ?? props.tintColor} />
      ) : (
        <SymbolView
          name={status === "playing" ? "stop.fill" : "speaker.wave.2"}
          size={props.iconSize ?? 13}
          tintColor={
            status === "playing" ? (props.activeTintColor ?? props.tintColor) : props.tintColor
          }
          tintColorClassName={props.tintColor ? undefined : "accent-foreground"}
          type="monochrome"
        />
      )}
    </Pressable>
  );
});
