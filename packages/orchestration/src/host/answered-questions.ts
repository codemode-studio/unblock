import type { ChatAttachment, OrchestrationV2TurnItem } from "@unblock/orchestration-contracts";
import { questionAnswerEntries } from "@unblock/orchestration-shared/questionAnswers";
import type * as DateTime from "effect/DateTime";

export type Question = Extract<OrchestrationV2TurnItem, { readonly type: "user_input_request" }>;

/** The message an answer was also sent as, when the chat has one. */
export const answerMessageId = ({ requestId }: Question) => `async-answer:${requestId}`;

/** An answered question as what the person said, for a chat that leaves this machine. */
export const answerTo = (
  item: Question,
):
  | {
      readonly text: string;
      readonly attachments: ReadonlyArray<ChatAttachment>;
      readonly at: DateTime.Utc;
    }
  | undefined => {
  if (item.questionAnswer === undefined) return undefined;
  const answered = questionAnswerEntries(item.questionAnswer, item.questions).flatMap(
    ({ question, text, noneSelected, attachments }) => {
      const answer = noneSelected ? "None selected" : text;
      return answer === "" && attachments.length === 0
        ? []
        : [{ text: [question, answer].filter(Boolean).join("\n"), attachments }];
    },
  );
  return answered.length === 0
    ? undefined
    : {
        text: answered.map(({ text }) => text).join("\n\n"),
        attachments: answered.flatMap(({ attachments }) => attachments),
        at: item.completedAt ?? item.updatedAt,
      };
};
