import type { ModelSelection } from "@unblock/orchestration-contracts";
import type {
  ProviderTextGeneration,
  ThreadTitleGenerationInput,
} from "@unblock/provider-core/server/textGeneration";

type WithoutModel<I> = Omit<I, "modelSelection"> & {
  readonly modelSelection?: ModelSelection | undefined;
};

export type TitleInput = WithoutModel<ThreadTitleGenerationInput>;

/** How an agent writes short text. A writer given no modelSelection chooses its own model. */
export type TextWriter = {
  readonly [K in keyof ProviderTextGeneration]: (
    input: WithoutModel<Parameters<ProviderTextGeneration[K]>[0]>,
  ) => ReturnType<ProviderTextGeneration[K]>;
};

/** `generation` as a TextWriter that writes on `model` when it is given none. */
export const withDefaultModel = (
  generation: ProviderTextGeneration,
  model: ModelSelection,
): TextWriter => {
  const on = <I extends { readonly modelSelection?: ModelSelection | undefined }>(input: I) => ({
    ...input,
    modelSelection: input.modelSelection ?? model,
  });
  return {
    generateCommitMessage: (input) => generation.generateCommitMessage(on(input)),
    generatePrContent: (input) => generation.generatePrContent(on(input)),
    generateBranchName: (input) => generation.generateBranchName(on(input)),
    generateThreadTitle: (input) => generation.generateThreadTitle(on(input)),
    generateReviewGuide: (input) => generation.generateReviewGuide(on(input)),
    generateTranscriptionPostProcessing: (input) =>
      generation.generateTranscriptionPostProcessing(on(input)),
  };
};
