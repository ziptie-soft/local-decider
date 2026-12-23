import { join } from 'node:path';

import type { Paths } from '../../paths.ts';
import type { ModelDescriptor } from '../descriptor.ts';

export interface PinnedFile {
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly file: string;
  /** Oldest llama.cpp build (`bNNNNN`) that runs this GGUF; unset = `LLAMA_MINIMUM_BUILD`. */
  readonly minimumBuild?: string;
}

/** Oldest llama.cpp build with `/v1/systemone` and d3 support (PR #30383). */
const LLAMA_MINIMUM_BUILD = 'b11572';

const HF = 'https://huggingface.co/ggml-org';

const pin = (
  repo: string,
  rev: string,
  file: string,
  bytes: number,
  hex: string,
  minimumBuild?: string,
): PinnedFile => ({
  url: `${HF}/${repo}/resolve/${rev}/${file}`,
  sha256: `sha256:${hex}`,
  bytes,
  file,
  ...(minimumBuild === undefined ? {} : { minimumBuild }),
});

/** Nemotron 3.5 Decision support landed in llama.cpp PR #33620; first release tag `b13209`. */
const NEMOTRON_BUILD = 'b13209';
const NEMOTRON_REV = 'be8a762f2ec4572a4e1498fd080c122e4cdbda04';

export const GGUF: Readonly<Record<string, PinnedFile>> = {
  'd3-mini-q4_k_m': pin(
    'vllm-d3-mini-GGUF',
    '8b29fd3b87373ea85fa59cc2f26251c1591d771a',
    'vllm-d3-mini-Q4_K_M.gguf',
    3707523584,
    '1e5e5a87dd6903b6d8585331eee94a2f01d5069e369b143e1dceb9de51ba2902',
  ),
  'd3-mini-q8_0': pin(
    'vllm-d3-mini-GGUF',
    '8b29fd3b87373ea85fa59cc2f26251c1591d771a',
    'vllm-d3-mini-Q8_0.gguf',
    5157835264,
    'a4639297e407dd58d28dd2d23d112f853d0a78d13cbe86cdb644d23c8a84e62f',
  ),
  'd3-nano-q8_0': pin(
    'vllm-d3-nano-GGUF',
    'f2256dfaff5b8337e8bf67ca064aeef18ee14a79',
    'vllm-d3-nano-Q8_0.gguf',
    2552358496,
    'a4d7563d9622a4c34cc7276a3381c3e27a25bbf8d4c0f5ee2f1404fc89ce2ab9',
  ),
  'd3-lite-q8_0': pin(
    'vllm-d3-lite-GGUF',
    '0d544132bc35075d6346013f56454ea6dc19e640',
    'vllm-d3-lite-Q8_0.gguf',
    1082017408,
    '14e1d3ad398bdc245b5afe42e4e2a90e12b17fac699d3ab28c3b7632aaacc827',
  ),
  'kev-0.8b-q8_0': pin(
    'Kev-0.8B-GGUF',
    '9231cb757e3320120077e42e52371971968f008d',
    'Kev-0.8B-Q8_0.gguf',
    812406304,
    '27278f34eb3273bceea4c053dc50dd61a5161da21a718c4aacdf8fd5830771d0',
  ),
  'd3-flash-q4_k_m': pin(
    'vllm-d3-flash-GGUF',
    '1307737011b75c2d1f389243484296d9d6c54a4f',
    'vllm-d3-flash-Q4_K_M.gguf',
    6603024896,
    'b8753da41b5170a884528940e4403d1a6bdef78de674f11b22358aeceea7750f',
  ),
  'nemotron-decision-8b-q4_k_m': pin(
    'NVIDIA-Nemotron-3.5-Decision-8B-GGUF',
    NEMOTRON_REV,
    'NVIDIA-Nemotron-3.5-Decision-8B-Q4_K_M.gguf',
    5765711136,
    '70d8ea741be0d1a896dac4b4dc57c750ac62a994dc919e5c47e6c72e8c0a0768',
    NEMOTRON_BUILD,
  ),
  'nemotron-decision-8b-q8_0': pin(
    'NVIDIA-Nemotron-3.5-Decision-8B-GGUF',
    NEMOTRON_REV,
    'NVIDIA-Nemotron-3.5-Decision-8B-Q8_0.gguf',
    9028879648,
    '610d8cde5ddcd3f9440e69b332f6312fc96ae50e1d1b03da2874979a6b8b99d2',
    NEMOTRON_BUILD,
  ),
};

export const LLAMA_MODELS: readonly ModelDescriptor<'llama-vulkan'>[] = [
  {
    id: 'd3-mini-q4_k_m',
    engine: 'llama-vulkan',
    label: 'D3 Mini Q4_K_M',
    downloadGb: 3.7,
    memoryGb: 5,
    latencyHint: null,
    recommended: true,
    quality: { decisionIndex: 50 },
    source: 'https://huggingface.co/ggml-org/vllm-d3-mini-GGUF',
    // Verified from ggml-org/vllm-d3-mini-GGUF cardData.base_model, 2026-11-12.
    baseModel: 'vllm-sr/d3-mini',
    quant: 'Q4_K_M',
  },
  {
    id: 'd3-nano-q8_0',
    engine: 'llama-vulkan',
    label: 'D3 Nano Q8_0',
    downloadGb: 2.6,
    memoryGb: 3.5,
    latencyHint: null,
    quality: { decisionIndex: 34.3 },
    source: 'https://huggingface.co/ggml-org/vllm-d3-nano-GGUF',
    // Verified from ggml-org/vllm-d3-nano-GGUF cardData.base_model, 2026-11-12.
    baseModel: 'vllm-sr/d3-nano',
    quant: 'Q8_0',
  },
  {
    id: 'd3-lite-q8_0',
    engine: 'llama-vulkan',
    label: 'D3 Lite Q8_0',
    downloadGb: 1.1,
    memoryGb: 2,
    latencyHint: '~0.15–0.6 s (Radeon 880M Vulkan, measured here)',
    source: 'https://huggingface.co/ggml-org/vllm-d3-lite-GGUF',
    // Verified from ggml-org/vllm-d3-lite-GGUF cardData.base_model, 2026-11-12.
    baseModel: 'vllm-sr/d3-lite',
    quant: 'Q8_0',
  },
  {
    id: 'd3-mini-q8_0',
    engine: 'llama-vulkan',
    label: 'D3 Mini Q8_0',
    downloadGb: 5.2,
    memoryGb: 6.5,
    latencyHint: null,
    source: 'https://huggingface.co/ggml-org/vllm-d3-mini-GGUF',
    // Verified from ggml-org/vllm-d3-mini-GGUF cardData.base_model, 2026-11-12.
    baseModel: 'vllm-sr/d3-mini',
    quant: 'Q8_0',
  },
  {
    id: 'd3-flash-q4_k_m',
    engine: 'llama-vulkan',
    label: 'D3 Flash Q4_K_M',
    downloadGb: 6.6,
    memoryGb: 8,
    latencyHint: null,
    source: 'https://huggingface.co/ggml-org/vllm-d3-flash-GGUF',
    // Verified from ggml-org/vllm-d3-flash-GGUF cardData.base_model, 2026-11-12.
    baseModel: 'vllm-sr/d3-flash',
    quant: 'Q4_K_M',
  },
  {
    id: 'kev-0.8b-q8_0',
    engine: 'llama-vulkan',
    label: 'Kev 0.8B Q8_0',
    downloadGb: 0.8,
    // file 0.81 GB + KV cache at ctx 4096; Vulkan RSS (0.3 GB) undercounts GPU-mapped weights
    memoryGb: 1.5,
    latencyHint: '~0.15–0.45 s (Radeon 880M Vulkan, measured here)',
    source: 'https://huggingface.co/ggml-org/Kev-0.8B-GGUF',
    // Verified from ggml-org/Kev-0.8B-GGUF cardData.base_model, 2026-11-27.
    baseModel: 'jaredpalmer/kev-0.8b',
    quant: 'Q8_0',
  },
  {
    id: 'nemotron-decision-8b-q4_k_m',
    engine: 'llama-vulkan',
    label: 'Nemotron 3.5 Decision 8B Q4_K_M',
    downloadGb: 5.8,
    // file 5.77 GB + f16 KV cache at ctx 4096 (34 layers × 8 KV heads × 128 dims, 0.57 GB) + ~1 GB
    // compute buffer at -ub 4096; estimated from config.json, not measured
    memoryGb: 7.5,
    latencyHint: null,
    recommended: false,
    source: 'https://huggingface.co/ggml-org/NVIDIA-Nemotron-3.5-Decision-8B-GGUF',
    // Verified from ggml-org/NVIDIA-Nemotron-3.5-Decision-8B-GGUF cardData.base_model, 2026-12-23.
    baseModel: 'nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16',
    quant: 'Q4_K_M',
  },
  {
    id: 'nemotron-decision-8b-q8_0',
    engine: 'llama-vulkan',
    label: 'Nemotron 3.5 Decision 8B Q8_0',
    downloadGb: 9.0,
    // file 9.03 GB + the same 0.57 GB KV cache and ~1 GB compute buffer; estimated, not measured
    memoryGb: 10.5,
    latencyHint: null,
    recommended: false,
    source: 'https://huggingface.co/ggml-org/NVIDIA-Nemotron-3.5-Decision-8B-GGUF',
    // Verified from ggml-org/NVIDIA-Nemotron-3.5-Decision-8B-GGUF cardData.base_model, 2026-12-23.
    baseModel: 'nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16',
    quant: 'Q8_0',
  },
];

export const LLAMA_MODEL_IDS = LLAMA_MODELS.map((model) => model.id) as [string, ...string[]];

export const ggufDir = (paths: Paths): string => join(paths.models, 'gguf');

/** The oldest llama.cpp build that runs `id`. */
export function llamaMinimumBuild(id: string): string {
  return GGUF[id]?.minimumBuild ?? LLAMA_MINIMUM_BUILD;
}

export function ggufPath(paths: Paths, id: string): string | undefined {
  const pinned = GGUF[id];
  return pinned === undefined ? undefined : join(ggufDir(paths), pinned.file);
}
