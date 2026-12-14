import { useRef, useState } from "react";
import { CheckIcon, ImageIcon, ImageOffIcon, UploadIcon } from "lucide-react";
import { toast } from "sonner";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";

const backgrounds = [
  { id: "winter", label: "雪原暖阳", src: "/login/winter.webp" },
  { id: "moon", label: "月夜粮站", src: "/login/moon.webp" },
  { id: "ink", label: "梯田鹭影", src: "/login/ink.webp" },
  { id: "none", label: "无背景", src: "" },
];
const storageKey = "banghe.login.background";

function loadBackground() {
  try {
    const id = localStorage.getItem(storageKey);
    const custom = localStorage.getItem(storageKey + ".custom") ?? "";
    return {
      id: backgrounds.some((item) => item.id === id) || (id === "custom" && custom) ? id : "winter",
      custom,
    };
  } catch {
    return { id: "winter", custom: "" };
  }
}

// 本机仅保留一张自定义图。缩放后再编码，避免原始照片耗尽 WebView 的存储配额。
async function prepareImage(file: File) {
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
    throw new Error("请选择 JPG、PNG 或 WebP 图片");
  }
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error("无法读取图片，请换一张试试");
  });
  try {
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 2560 / bitmap.width, 1600 / bitmap.height);
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法处理图片");
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const data = canvas.toDataURL("image/webp", 0.88);
    return data.length > 1_800_000 ? canvas.toDataURL("image/webp", 0.7) : data;
  } finally {
    bitmap.close();
  }
}

export function LoginBackdrop() {
  const [{ id, custom }, setBackground] = useState(loadBackground);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const options = custom ? [...backgrounds, { id: "custom", label: "我的图片", src: custom }] : backgrounds;
  const active = options.find((item) => item.id === id) ?? backgrounds[0];

  function select(next: string, image = custom) {
    try {
      if (image !== custom) {
        if (image) localStorage.setItem(storageKey + ".custom", image);
        else localStorage.removeItem(storageKey + ".custom");
      }
      localStorage.setItem(storageKey, next);
    } catch {
      toast.error("无法保存背景，请检查本机存储空间");
      return;
    }
    setBackground({ id: next, custom: image });
    setOpen(false);
  }

  async function upload(file: File) {
    setBusy(true);
    try {
      select("custom", await prepareImage(file));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "无法处理图片");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {active.src && (
        <div aria-hidden className="pointer-events-none fixed inset-0">
          <img src={active.src} alt="" className="size-full object-cover" />
          <div className="absolute inset-0 bg-black/10 dark:bg-black/40" />
        </div>
      )}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger className="fixed top-4 right-4 z-10 inline-flex items-center gap-2 rounded-full bg-background/90 px-4 py-2 text-sm font-medium shadow-sm ring-1 ring-foreground/10 backdrop-blur hover:bg-background">
          <ImageIcon className="size-4" />更换背景
        </PopoverTrigger>
        <PopoverContent align="end" sideOffset={8} className="max-h-[var(--available-height)] overflow-y-auto">
          <PopoverTitle>登录背景</PopoverTitle>
          <div className="grid grid-cols-2 gap-3">
            {options.map(({ id: key, label, src }) => (
              <button key={key} type="button" disabled={busy} aria-pressed={id === key}
                className="group flex flex-col gap-1.5 text-xs" onClick={() => select(key)}>
                <span className="relative grid aspect-video w-full place-items-center overflow-hidden rounded-lg bg-muted ring-1 ring-border group-hover:ring-primary group-aria-pressed:ring-2 group-aria-pressed:ring-primary">
                  {src ? <img src={src} alt="" className="absolute size-full object-cover" />
                    : <ImageOffIcon className="size-5 text-muted-foreground" />}
                  {id === key && <CheckIcon className="absolute top-1 right-1 size-5 rounded-full bg-primary p-1 text-primary-foreground" />}
                </span>
                {label}
              </button>
            ))}
            <button type="button" disabled={busy} onClick={() => input.current?.click()}
              className="flex items-center justify-center gap-2 rounded-lg border border-dashed py-2 hover:bg-muted odd:col-span-full">
              <UploadIcon className="size-4" />{busy ? "处理中…" : custom ? "替换图片" : "上传图片"}
            </button>
          </div>
          <p className="text-xs text-muted-foreground">JPG、PNG、WebP · 仅保存在本机</p>
          {custom && (
            <button type="button" disabled={busy} className="text-xs text-destructive hover:underline"
              onClick={() => select(active.id === "custom" ? "none" : active.id, "")}>
              移除我的图片
            </button>
          )}
        </PopoverContent>
      </Popover>
      <input ref={input} hidden type="file" accept="image/jpeg,image/png,image/webp"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void upload(file);
        }} />
    </>
  );
}
