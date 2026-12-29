import { AssistantRuntimeProvider, ComposerPrimitive, MessagePrimitive, ThreadPrimitive, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { cn } from "cn";
import { SendIcon, SquareIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { Line } from "./machine.js";

const toMessage = ({ id, role, text }: Line): ThreadMessageLike => ({ id, role, content: [{ type: "text", text }] });

const Message = ({ mine }: { mine: boolean }) => (
  <MessagePrimitive.Root className={cn("max-w-[85%] rounded-lg px-3 py-2 text-sm whitespace-pre-wrap", mine ? "self-end bg-primary/85 text-primary-foreground" : "self-start bg-black/60")}>
    <MessagePrimitive.Parts />
  </MessagePrimitive.Root>
);

export function Transcript({ lines, inCall, answering, onType, onCancel }: {
  lines: Line[]; inCall: boolean; answering: boolean; onType(text: string): void; onCancel(): void;
}) {
  const runtime = useExternalStoreRuntime({
    messages: lines,
    convertMessage: toMessage,
    isRunning: answering,
    isDisabled: !inCall,
    onNew: async ({ content }) => onType(content.map((part) => (part.type === "text" ? part.text : "")).join("")),
    onCancel: async () => onCancel(),
  });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Root className="flex min-h-0 w-full max-w-xl flex-col gap-2">
        <ThreadPrimitive.Viewport className="flex max-h-[28dvh] flex-col gap-2 overflow-y-auto">
          <ThreadPrimitive.Messages>{({ message }) => <Message mine={message.role === "user"} />}</ThreadPrimitive.Messages>
        </ThreadPrimitive.Viewport>
        {inCall && (
          <ComposerPrimitive.Root className="flex items-center gap-2 rounded-full border bg-black/60 py-1 pr-1 pl-4">
            <ComposerPrimitive.Input rows={1} placeholder="Type instead of speaking…" aria-label="Type instead of speaking" className="flex-1 resize-none bg-transparent text-base outline-none" />
            {answering
              ? <ComposerPrimitive.Cancel asChild><Button size="icon" className="rounded-full" aria-label="Stop the answer"><SquareIcon /></Button></ComposerPrimitive.Cancel>
              : <ComposerPrimitive.Send asChild><Button size="icon" className="rounded-full" aria-label="Send"><SendIcon /></Button></ComposerPrimitive.Send>}
          </ComposerPrimitive.Root>
        )}
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}
