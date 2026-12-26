export interface UploadCandidate {
  file: File;
  relPath: string;
}

interface EntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (success: (file: File) => void, error?: (err: unknown) => void) => void;
  createReader?: () => {
    readEntries: (success: (entries: EntryLike[]) => void, error?: (err: unknown) => void) => void;
  };
}

function fileRelPath(f: File): string {
  const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath;
  return rel && rel.trim() ? rel : f.name;
}

/** Read ALL batches from a DirectoryReader; browsers cap each readEntries() call at 100 items. */
async function readAllDirEntries(dir: EntryLike, prefix: string, out: UploadCandidate[], depth: number): Promise<void> {
  if (depth > 20 || !dir.createReader) return;
  const reader = dir.createReader();
  for (let guard = 0; guard < 500; guard++) {
    const batch = await new Promise<EntryLike[]>((resolve) => {
      try {
        reader.readEntries((entries) => resolve(entries || []), () => resolve([]));
      } catch {
        resolve([]);
      }
    });
    if (batch.length === 0) break;
    for (const entry of batch) {
      if (entry.isFile && entry.file) {
        const file = await new Promise<File | null>((resolve) => {
          try {
            entry.file!(resolve, () => resolve(null));
          } catch {
            resolve(null);
          }
        });
        if (file) out.push({ file, relPath: `${prefix}${file.name}` });
      } else if (entry.isDirectory) {
        await readAllDirEntries(entry, `${prefix}${entry.name}/`, out, depth + 1);
      }
    }
  }
}

/** Traverse dropped folders or multi-selected files, preserving relative paths. */
export async function collectDroppedFiles(dt: DataTransfer): Promise<UploadCandidate[]> {
  const items = Array.from(dt.items || []);
  const entries = items
    .map((it) => {
      try {
        const ext = (it as DataTransferItem & { webkitGetAsEntry?: () => EntryLike | null }).webkitGetAsEntry;
        return typeof ext === "function" ? ext.call(it) : null;
      } catch {
        return null;
      }
    })
    .filter((e): e is EntryLike => Boolean(e));

  if (entries.length > 0) {
    const out: UploadCandidate[] = [];
    await Promise.all(
      entries.map(async (entry) => {
        if (entry.isFile && entry.file) {
          const file = await new Promise<File | null>((resolve) => {
            try {
              entry.file!(resolve, () => resolve(null));
            } catch {
              resolve(null);
            }
          });
          // For root-dropped files fullPath is '/name'; prefer top-level entry.name.
          if (file) out.push({ file, relPath: fileRelPath(file) !== file.name ? fileRelPath(file) : file.name });
        } else if (entry.isDirectory) {
          await readAllDirEntries(entry, `${entry.name}/`, out, 0);
        }
      }),
    );
    if (out.length > 0) return sortCandidates(out);
  }

  return sortCandidates(Array.from(dt.files || []).map((file) => ({ file, relPath: fileRelPath(file) })));
}

export function sortCandidates(list: UploadCandidate[]): UploadCandidate[] {
  return list.slice().sort((a, b) => a.relPath.localeCompare(b.relPath, "zh-CN", { numeric: true, sensitivity: "base" }));
}

/** Filter pure OS noise client-side so progress counts are meaningful; server still validates types. */
export function isClientNoise(relPath: string): boolean {
  const segs = relPath.replace(/\\/g, "/").split("/").filter(Boolean);
  const name = segs[segs.length - 1] || "";
  if (segs.includes("__MACOSX") || segs.includes(".git")) return true;
  if (name.startsWith(".") || name.startsWith("~$")) return true;
  return false;
}

export type UploadMode = "smart" | "auto" | "merge" | "separate";

export interface UploadedBrief {
  id: string;
  name: string;
  role: string | null;
  status: string;
  excluded: boolean;
}

export interface DirectGroupPayload {
  title: string;
  subject: string | null;
  files: Array<{ fileId: string; role: string }>;
}

function baseNameNoExt(name: string): string {
  const b = name.split(/[\\/]/).pop() || name;
  const idx = b.lastIndexOf(".");
  return idx > 0 ? b.slice(0, idx) : b;
}

function isQuestionLike(role: string | null | undefined): boolean {
  return role === "question" || role === "mixed" || role === "unknown" || role == null;
}

/** Build deterministic groups for legacy explicit modes without calling the grouping model. */
export function buildDirectGroups(mode: "merge" | "separate", files: UploadedBrief[]): DirectGroupPayload[] {
  const usable = files.filter((f) => f.status === "ready" && !f.excluded);
  if (mode === "separate") {
    return usable.map((f) => ({
      title: baseNameNoExt(f.name),
      subject: null,
      files: [{ fileId: f.id, role: "question" }],
    }));
  }
  const nonAnswer = usable.filter((f) => f.role !== "answer" && f.role !== "explanation");
  const anchor = nonAnswer[0] || usable[0];
  const title = anchor ? baseNameNoExt(anchor.name) : "合并试卷";
  const outFiles = usable.map((f, i) => ({
    fileId: f.id,
    role: i === 0 && !usable.some((u) => isQuestionLike(u.role)) ? "question" : (f.role || "question"),
  }));
  return outFiles.length ? [{ title, subject: null, files: outFiles }] : [];
}
