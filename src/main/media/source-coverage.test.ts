import { expect, it } from "vitest";
import { sourceCoverageProblem } from "./source-coverage";

it("blocks an implicit freeze or truncated original sound while respecting source-time trim at any speed", () => {
  expect(sourceCoverageProblem({ trimOutSec: 4, videoDurationSec: 3, audioDurationSec: 3.03, audioRequired: true })).toMatch(/画面/);
  expect(sourceCoverageProblem({ trimOutSec: 4, videoDurationSec: 4.08, audioDurationSec: 3.03, audioRequired: true })).toMatch(/声音/);
  expect(sourceCoverageProblem({ trimOutSec: 4, videoDurationSec: 4.08, audioDurationSec: 3.03, audioRequired: false })).toBeNull();
  expect(sourceCoverageProblem({ trimOutSec: 4, videoDurationSec: 4, audioDurationSec: 4, audioRequired: true })).toBeNull();
  expect(sourceCoverageProblem({ trimOutSec: 4, videoDurationSec: null, audioDurationSec: 4, audioRequired: true })).toMatch(/无法确认/);
});
