import { afterEach, describe, expect, test } from "bun:test";
import { openHome } from "../src/home.ts";
import { cleanUp, folder } from "./help.ts";

const device = { id: "phone", mayConnect: false };

function withDownloads(answer: (url: string) => Response) {
  const asked: string[] = [];
  const download = (async (input: string | URL | Request) => {
    const url = String(input);
    asked.push(url);
    return answer(url);
  }) as typeof fetch;
  const home = openHome({ folder: folder(), download });
  const get = (path: string) =>
    home.handle(new Request(`http://home${path}`), path, device);
  return { home, asked, get };
}

afterEach(cleanUp);

describe("speech models", () => {
  test("fetches an allowed file once, at its pinned revision, then serves the kept copy", async () => {
    const { home, asked, get } = withDownloads(
      () => new Response('{"model_type":"moonshine"}'),
    );
    const path = "/voice/models/onnx-community/moonshine-base-ONNX/config.json";
    const [first, second] = await Promise.all([get(path), get(path)]);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ model_type: "moonshine" });
    expect(await second.json()).toEqual({ model_type: "moonshine" });
    expect((await get(path)).headers.get("cache-control")).toContain(
      "immutable",
    );
    expect(asked).toEqual([
      "https://huggingface.co/onnx-community/moonshine-base-ONNX/resolve/b1e9b6aae3c3c7298f10c3798393fdf38e8fbbad/config.json",
    ]);
    home.close();
  });

  test("refuses anything off the list without asking Hugging Face", async () => {
    const { home, asked, get } = withDownloads(() => new Response("x"));
    for (const path of [
      "/voice/models/onnx-community/moonshine-base-ONNX/onnx/encoder_model.onnx",
      "/voice/models/someone/else/config.json",
      "/voice/models/onnx-community/silero-vad/../moonshine-base-ONNX/config.json",
      "/voice/models/onnx-community/silero-vad/onnx/model.onnx/../../config.json",
    ]) {
      expect((await get(path)).status).toBe(404);
    }
    expect(asked).toEqual([]);
    home.close();
  });

  test("a busy Hugging Face is asked once more", async () => {
    let busy = 1;
    const { home, asked, get } = withDownloads(() =>
      busy-- > 0
        ? new Response("slow down", { status: 429 })
        : new Response("vad"),
    );
    const response = await get(
      "/voice/models/onnx-community/silero-vad/onnx/model.onnx",
    );
    expect(await response.text()).toBe("vad");
    expect(asked).toHaveLength(2);
    home.close();
  });

  test("a failed download is a 502 and keeps nothing, so the next ask tries again", async () => {
    let fail = true;
    const { home, asked, get } = withDownloads(() =>
      fail ? new Response("gone", { status: 404 }) : new Response("vad"),
    );
    const path = "/voice/models/onnx-community/silero-vad/onnx/model.onnx";
    expect((await get(path)).status).toBe(502);
    fail = false;
    const again = await get(path);
    expect(again.status).toBe(200);
    expect(await again.text()).toBe("vad");
    expect(asked).toHaveLength(2);
    home.close();
  });
});
