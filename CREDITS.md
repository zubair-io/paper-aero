# Credits

What Paper Aero uses of other people's work beyond its packages, which come with their own licences.

## Eve, the voice in Talk

- **Model:** [Pocket TTS](https://huggingface.co/kyutai/pocket-tts-without-voice-cloning) by [Kyutai](https://kyutai.org), `english_2026-10`, under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- **Voice:** `eve`, which Kyutai [made](https://huggingface.co/kyutai/tts-voices) from speaker p361 of the [VCTK recordings](https://datashare.ed.ac.uk/handle/10283/3443) by the Centre for Speech Technology Research, University of Edinburgh, under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- **Changed:** Paper Aero makes the model smaller, by storing most of it in 8 bits a number, and leaves out the part that copies voices (`core/src/eve-model.ts`). Neither Kyutai nor the university endorses this.
- **Runs with:** [phonon-tts](https://github.com/gradium-ai/xn-ptts) by Gradium, MIT or Apache 2.0.

None of these files are in this repository. A home fetches them from Hugging Face the first time someone talks to it. Kyutai asks that the model isn't used to imitate people without their consent, to deceive, or for anything unlawful or harmful.

## The models that listen

- [Moonshine](https://huggingface.co/onnx-community/moonshine-base-ONNX) by Useful Sensors turns speech into words. MIT.
- [Smart Turn](https://huggingface.co/pipecat-ai/smart-turn-v3) by Pipecat hears whether someone is done. BSD 2-Clause.
- [Silero VAD](https://huggingface.co/onnx-community/silero-vad) by Silero hears whether someone speaks. MIT.

## The engine and the model in the Mac app

- [Ollama](https://github.com/ollama/ollama) runs the model. MIT. The app holds their own build, as they signed it, with the licences of what is in it.
- [Muse Glimmer 1.5](https://ollama.com/library/muse-glimmer-1.5) is offered on the first start. Apache 2.0, with a policy on how it may be used. It isn't in the app: it's downloaded from Ollama when you pick it.

## The program that uses apps on a Mac

- [Cua Driver](https://github.com/trycua/cua) by Cua AI reads windows and presses buttons in them. MIT. It isn't in the app or this repository: you install it yourself.
