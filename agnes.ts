/**
 * Agnes AI 供应商适配文件（Toonflow 2.0）
 * @version 1.0.0
 *
 * 将 Agnes Video 2.5 Flash（视频）与 Agnes Image 2.5 Flash（图片）接入 Toonflow。
 * 视频：POST /v1/videos 提交任务，GET /agnesapi 轮询状态，完成后下载成片返回。
 * 图片：POST /v1/images/generations 同步返回图片地址。
 * 本地素材（base64 / 二进制 / 本地地址）会先转为 data URI 再提交，Agnes 已验证接受 data URI 图片输入。
 */

export default {
  id: "agnes",
  label: "Agnes AI",
  version: "1.0.0",
  readme: `# Agnes AI

Agnes 官方 API 供应商：视频模型 Agnes Video 2.5 Flash（固定 720P，单条 4–12 秒），图片模型 Agnes Image 2.5 Flash（1K–4K）。

使用前在上方填写 Agnes API Key（在 Agnes 平台获取）。API 地址一般保持默认；如需使用 .cn 域名可修改为 https://apihub.agnes-ai.cn。

视频支持四种玩法：文生视频、首帧/首尾帧（关键帧）生成、参考图（最多 5 张）与参考音频（最多 3 段）生成。注意：Flash 不支持参考视频，也不能生成音乐，视频自带音效以 Agnes 输出为准。

本地图片会以 data URI 形式提交，无需图床；公网图片地址会直接透传。`,

  rules: [
    {
      type: "input",
      field: "apiKey",
      title: "API 密钥",
      value: "",
      props: {
        type: "password",
        showPassword: true,
        autocomplete: "off",
        placeholder: "请输入 Agnes API Key"
      }
    },
    {
      type: "input",
      field: "baseUrl",
      title: "API 地址（可选）",
      value: "https://apihub.agnes-ai.com",
      props: {
        autocomplete: "off",
        placeholder: "https://apihub.agnes-ai.com"
      }
    }
  ],

  models: [
    {
      id: "agnes-video-2.5-flash",
      label: "Agnes Video 2.5 Flash（720P）",
      type: "video",
      mode: ["text", "singleImage", "startFrameOptional", "endFrameOptional", "startEndRequired", ["imageReference:5", "audioReference:3"]],
      durationResolutionMap: [
        { duration: [4, 5, 6, 7, 8, 9, 10, 11, 12], resolution: ["720p"], ratio: ["16:9", "9:16", "1:1", "4:3", "3:4"] }
      ]
    },
    {
      id: "agnes-image-2.5-flash",
      label: "Agnes Image 2.5 Flash",
      type: "image",
      mode: ["text", "singleImage", "multiReference"],
      imageSizes: ["1K", "2K", "3K", "4K"],
      imageRatios: ["1:1", "3:4", "4:3", "16:9", "9:16", "2:3", "3:2", "21:9"]
    }
  ],

  agnesConfig() {
    const apiKey = this.config.apiKey?.trim();
    if (!apiKey) {
      throw new Error("请先在供应商设置中填写 Agnes API Key");
    }
    let baseUrl = (typeof this.config.baseUrl === "string" && this.config.baseUrl.trim())
      ? this.config.baseUrl.trim()
      : "https://apihub.agnes-ai.com";
    baseUrl = baseUrl.replace(/\/+$/, "");
    if (baseUrl.endsWith("/v1")) baseUrl = baseUrl.slice(0, -3);
    return { apiKey, baseUrl };
  },

  agnesHeaders(apiKey) {
    return {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json"
    };
  },

  async agnesError(response, prefix) {
    const text = await response.text().catch(() => "");
    let reason = "";
    try { reason = this.tool.errorMessage(text) || ""; } catch { reason = ""; }
    if (!reason) reason = text.slice(0, 300);
    if (response.status === 401 || response.status === 403) {
      throw new Error(`Agnes API Key 无效或无权限（HTTP ${response.status}）：${reason}`);
    }
    if (response.status === 429) {
      throw new Error(`Agnes 请求被限流（HTTP 429），请稍后再试：${reason}`);
    }
    if (response.status === 503 && /queue/i.test(text)) {
      throw new Error(`Agnes 视频队列已满（video_queue_full），请稍后重试：${reason}`);
    }
    throw new Error(`${prefix}（HTTP ${response.status}）：${reason}`);
  },

  isLocalUrl(url) {
    try {
      const host = new URL(url).hostname;
      return host === "localhost" || host === "::1"
        || host.startsWith("127.") || host.startsWith("10.") || host.startsWith("192.168.")
        || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
    } catch {
      return false;
    }
  },

  async mediaToAgnesValue(media, signal) {
    if (media.type === "url" && !this.isLocalUrl(media.url)) {
      return media.url;
    }
    let bytes;
    let mimeType = media.mimeType || "";
    if (media.type === "url") {
      const resp = await this.tool.fetch(media.url, { signal });
      if (!resp.ok) {
        throw new Error(`下载参考素材失败（HTTP ${resp.status}）：${media.url}`);
      }
      bytes = new Uint8Array(await resp.arrayBuffer());
      if (!mimeType) mimeType = resp.headers.get("content-type") || "";
    } else if (media.type === "base64") {
      if (media.data.startsWith("data:")) return media.data;
      return `data:${mimeType || "application/octet-stream"};base64,${media.data}`;
    } else {
      bytes = media.data;
    }
    return `data:${mimeType || "application/octet-stream"};base64,${Buffer.from(bytes).toString("base64")}`;
  },

  sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      if (signal) {
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(signal.reason || new Error("已取消"));
        }, { once: true });
      }
    });
  },

  async generateVideo(request) {
    this.signal?.throwIfAborted();
    const { apiKey, baseUrl } = this.agnesConfig();

    if (request.model !== "agnes-video-2.5-flash") {
      throw new Error(`不支持的视频模型：${request.model}`);
    }
    if (request.other && Object.keys(request.other).length > 0) {
      throw new Error(`不支持的额外参数：${Object.keys(request.other).join("、")}`);
    }
    const refVideos = request.videos || [];
    if (refVideos.length > 0) {
      throw new Error("Agnes Video 2.5 Flash 不支持参考视频，请改用参考图或参考音频");
    }
    const duration = request.duration === undefined ? 5 : request.duration;
    if (!Number.isInteger(duration) || duration < 4 || duration > 12) {
      throw new Error("Agnes Video 2.5 Flash 的时长须为 4–12 秒的整数");
    }
    if (request.resolution && request.resolution !== "720p") {
      throw new Error("Agnes Video 2.5 Flash 仅支持 720p 分辨率");
    }

    const signal = AbortSignal.any([
      AbortSignal.timeout(900000),
      ...(this.signal ? [this.signal] : [])
    ]);

    let firstFrame = request.firstFrame;
    let lastFrame = request.lastFrame;
    let refImages = request.images || [];
    const audios = request.audios || [];
    const mode = request.mode;
    const isFrameMode = mode === "startEndRequired" || mode === "endFrameOptional" || mode === "startFrameOptional";
    if (!firstFrame && !lastFrame && isFrameMode && refImages.length > 0) {
      firstFrame = refImages[0];
      lastFrame = refImages.length > 1 ? refImages[1] : undefined;
      refImages = lastFrame ? refImages.slice(2) : refImages.slice(1);
    }
    if (!firstFrame && mode === "singleImage" && refImages.length === 1) {
      firstFrame = refImages[0];
      refImages = [];
    }

    const body = {
      model: "agnes-video-2.5-flash",
      prompt: request.prompt,
      seconds: String(duration),
      size: "720P",
      n: 1
    };

    if (firstFrame || lastFrame) {
      if (refImages.length > 0 || audios.length > 0) {
        throw new Error("首尾帧模式不能同时使用参考图或参考音频");
      }
      body.mode = "keyframe";
      if (firstFrame) body.first_frame = await this.mediaToAgnesValue(firstFrame, signal);
      if (lastFrame) body.last_frame = await this.mediaToAgnesValue(lastFrame, signal);
    } else if (refImages.length > 0 || audios.length > 0) {
      if (refImages.length > 5) {
        throw new Error("Agnes 参考图最多 5 张");
      }
      if (audios.length > 3) {
        throw new Error("Agnes 参考音频最多 3 段");
      }
      body.mode = "reference";
      if (refImages.length > 0) {
        body.images = [];
        for (const img of refImages) {
          body.images.push(await this.mediaToAgnesValue(img, signal));
        }
      }
      if (audios.length > 0) {
        body.audios = [];
        for (const audio of audios) {
          body.audios.push(await this.mediaToAgnesValue(audio, signal));
        }
      }
      body.aspect_ratio = request.ratio || "16:9";
    } else {
      body.mode = "text";
      body.aspect_ratio = request.ratio || "16:9";
    }

    const createResponse = await this.tool.fetch(`${baseUrl}/v1/videos`, {
      method: "POST",
      headers: this.agnesHeaders(apiKey),
      body: JSON.stringify(body),
      signal
    });
    if (!createResponse.ok) {
      await this.agnesError(createResponse, "Agnes 视频任务创建失败");
    }
    const createData = await createResponse.json();
    const videoId = createData?.video_id || createData?.id;
    if (!videoId) {
      throw new Error(`Agnes 视频任务创建失败：响应中没有 video_id（${JSON.stringify(createData).slice(0, 300)}）`);
    }
    await this.saveTaskData?.({ videoId });

    return await this.waitAgnesVideo(baseUrl, apiKey, videoId, signal);
  },

  async waitAgnesVideo(baseUrl, apiKey, videoId, signal) {
    const maxAttempts = 150;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        await this.sleep(5000, signal);
      }
      this.signal?.throwIfAborted();
      const query = new URLSearchParams({ video_id: videoId, model_name: "agnes-video-2.5-flash" });
      const resp = await this.tool.fetch(`${baseUrl}/agnesapi?${query.toString()}`, {
        headers: { "Authorization": `Bearer ${apiKey}` },
        signal
      });
      if (!resp.ok) {
        await this.agnesError(resp, "Agnes 视频状态查询失败");
      }
      const data = await resp.json();
      const status = String(data?.status || "").toLowerCase();
      if (status === "completed") {
        const videoUrl = data?.url;
        if (!videoUrl) {
          throw new Error("Agnes 视频任务完成，但未返回视频地址");
        }
        const videoResp = await this.tool.fetch(videoUrl, { signal });
        if (!videoResp.ok) {
          throw new Error(`下载 Agnes 成片失败（HTTP ${videoResp.status}）`);
        }
        const bytes = new Uint8Array(await videoResp.arrayBuffer());
        return [{
          mediaType: "video",
          type: "binary",
          data: bytes,
          mimeType: "video/mp4"
        }];
      }
      if (status === "failed" || status === "error" || status === "cancelled" || status === "canceled") {
        let reason = "";
        try { reason = this.tool.errorMessage(JSON.stringify(data)) || ""; } catch { reason = ""; }
        throw new Error(`Agnes 视频生成失败${reason ? "：" + reason : ""}`);
      }
    }
    throw new Error("Agnes 视频生成超时（等待超过约 12 分钟），任务可能仍在处理中，请稍后重试");
  },

  async resumeTask(data) {
    this.signal?.throwIfAborted();
    const { apiKey, baseUrl } = this.agnesConfig();
    const videoId = data?.videoId;
    if (!videoId) {
      throw new Error("恢复数据缺少 videoId，无法恢复 Agnes 视频任务");
    }
    const signal = AbortSignal.any([
      AbortSignal.timeout(900000),
      ...(this.signal ? [this.signal] : [])
    ]);
    return await this.waitAgnesVideo(baseUrl, apiKey, videoId, signal);
  },

  async generateImage(request) {
    this.signal?.throwIfAborted();
    const { apiKey, baseUrl } = this.agnesConfig();

    if (request.model !== "agnes-image-2.5-flash") {
      throw new Error(`不支持的图片模型：${request.model}`);
    }
    if (request.other && Object.keys(request.other).length > 0) {
      throw new Error(`不支持的额外参数：${Object.keys(request.other).join("、")}`);
    }
    if (request.mask) {
      throw new Error("Agnes Image 2.5 Flash 不支持蒙版输入");
    }
    if (request.n !== undefined && request.n !== 1) {
      throw new Error("Agnes Image 2.5 Flash 一次仅生成 1 张图片");
    }
    if (request.outputFormat && String(request.outputFormat).toLowerCase() !== "png") {
      throw new Error("Agnes Image 2.5 Flash 仅输出 PNG 图片");
    }

    const sizeTiers = ["1K", "2K", "3K", "4K"];
    let size = request.size || "2K";
    if (!sizeTiers.includes(size)) {
      const match = /^(\d+)x(\d+)$/.exec(size);
      if (match) {
        const longEdge = Math.max(Number(match[1]), Number(match[2]));
        size = longEdge <= 1024 ? "1K" : longEdge <= 2048 ? "2K" : longEdge <= 3072 ? "3K" : "4K";
      } else {
        throw new Error(`Agnes 图片尺寸仅支持 ${sizeTiers.join("、")}，收到：${size}`);
      }
    }
    const ratioOptions = ["1:1", "3:4", "4:3", "16:9", "9:16", "2:3", "3:2", "21:9"];
    const ratio = request.ratio || "16:9";
    if (!ratioOptions.includes(ratio)) {
      throw new Error(`Agnes 图片比例不支持：${ratio}`);
    }

    const signal = AbortSignal.any([
      AbortSignal.timeout(360000),
      ...(this.signal ? [this.signal] : [])
    ]);

    const body = {
      model: "agnes-image-2.5-flash",
      prompt: request.prompt,
      size: size,
      ratio: ratio,
      extra_body: { response_format: "url" }
    };
    const images = request.images || [];
    if (images.length > 0) {
      body.extra_body.image = [];
      for (const img of images) {
        body.extra_body.image.push(await this.mediaToAgnesValue(img, signal));
      }
    }

    const response = await this.tool.fetch(`${baseUrl}/v1/images/generations`, {
      method: "POST",
      headers: this.agnesHeaders(apiKey),
      body: JSON.stringify(body),
      signal
    });
    if (!response.ok) {
      await this.agnesError(response, "Agnes 图片生成失败");
    }
    const result = await response.json();
    const url = result?.data?.[0]?.url;
    if (!url) {
      throw new Error("Agnes 图片生成成功但未返回图片地址");
    }
    return [{
      mediaType: "image",
      type: "url",
      url: url
    }];
  }
};
