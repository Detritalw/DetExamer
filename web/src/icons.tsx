import type { ComponentType } from "react";
import {
  Alert24Regular,
  ArrowLeft24Regular,
  ArrowRight24Regular,
  ArrowUndo24Regular,
  ArrowRedo24Regular,
  ArrowUp24Regular,
  ArrowMaximize24Regular,
  ArrowMinimize24Regular,
  Eraser24Regular,
  Keyboard24Regular,
  Add24Regular,
  Checkmark16Filled,
  ClipboardTextLtr24Regular,
  Clock24Regular,
  Copy24Regular,
  Filter24Regular,
  Grid24Regular,
  List24Regular,
  MoreHorizontal24Regular,
  Play24Regular,
  ChevronRight24Regular,
  ChevronDown24Regular,
  ClipboardTask24Regular,
  DataBarVertical24Regular,
  Dismiss24Regular,
  Delete24Regular,
  Home24Regular,
  Library24Regular,
  NoteAdd24Regular,
  Notebook24Regular,
  PaintBrush24Regular,
  Pen24Regular,
  Cursor24Regular,
  Search24Regular,
  ZoomIn24Regular,
  ZoomOut24Regular,
  ArrowFit24Regular,
  Settings24Regular,
  SignOut24Regular,
  Folder24Regular,
  FolderOpen24Regular,
  ArrowUpload24Regular,
  DocumentMultiple24Regular,
  ArrowClockwise24Regular,
  Warning24Regular,
  Camera24Regular,
  Image24Regular,
  Crop24Regular,
  Compose24Regular,
  Highlight24Regular,
  BranchCompare24Regular,
  TextUnderline24Regular,
  ArrowTrending24Regular,
  ArrowDown24Regular,
  CheckmarkCircle24Regular,
  Bookmark24Regular,
  DocumentText24Regular,
} from "@fluentui/react-icons";
import type { FluentIconsProps } from "@fluentui/react-icons";

/**
 * Project icon set: every icon in the UI must come from Microsoft Fluent UI
 * System Icons (`@fluentui/react-icons`). Keep this file as the single mapping
 * from semantic project names to Fluent icon components.
 */
type IconProps = FluentIconsProps;

function sized(Icon: ComponentType<IconProps>) {
  return function IconComponent({ width = 18, height = 18, style, ...rest }: IconProps) {
    return <Icon {...rest} style={{ width, height, flex: "none", ...style }} />;
  };
}

export const IconHome = sized(Home24Regular);
export const IconLibrary = sized(Library24Regular);
export const IconPractice = sized(ClipboardTask24Regular);
export const IconAnalysis = sized(DataBarVertical24Regular);
export const IconBell = sized(Alert24Regular);
export const IconGear = sized(Settings24Regular);
export const IconLogout = sized(SignOut24Regular);

export const IconArrowLeft = sized(ArrowLeft24Regular);
export const IconArrowRight = sized(ArrowRight24Regular);
export const IconCheck = sized(Checkmark16Filled);
export const IconClose = sized(Dismiss24Regular);
export const IconSend = sized(ArrowUp24Regular);
export const IconNote = sized(NoteAdd24Regular);
export const IconPen = sized(Pen24Regular);
export const IconPaintBrush = sized(PaintBrush24Regular);
export const IconCursor = sized(Cursor24Regular);
export const IconUndo = sized(ArrowUndo24Regular);
export const IconSearch = sized(Search24Regular);
export const IconZoomIn = sized(ZoomIn24Regular);
export const IconZoomOut = sized(ZoomOut24Regular);
export const IconFitView = sized(ArrowFit24Regular);
export const IconNotebook = sized(Notebook24Regular);
export const IconGrid = sized(Grid24Regular);
export const IconList = sized(List24Regular);
export const IconCamera = sized(Camera24Regular);
export const IconImage = sized(Image24Regular);
export const IconCrop = sized(Crop24Regular);
export const IconAdd = sized(Add24Regular);
export const IconFilter = sized(Filter24Regular);
export const IconClock = sized(Clock24Regular);
export const IconCopy = sized(Copy24Regular);
export const IconPlay = sized(Play24Regular);
export const IconMore = sized(MoreHorizontal24Regular);
export const IconChevronRight = sized(ChevronRight24Regular);
export const IconChevronDown = sized(ChevronDown24Regular);
export const IconExam = sized(ClipboardTextLtr24Regular);
export const IconEraser = sized(Eraser24Regular);
export const IconRedo = sized(ArrowRedo24Regular);
export const IconTrash = sized(Delete24Regular);
export const IconFullscreen = sized(ArrowMaximize24Regular);
export const IconCollapse = sized(ArrowMinimize24Regular);
export const IconKeyboard = sized(Keyboard24Regular);
export const IconFolder = sized(Folder24Regular);
export const IconFolderOpen = sized(FolderOpen24Regular);
export const IconUpload = sized(ArrowUpload24Regular);
export const IconFiles = sized(DocumentMultiple24Regular);
export const IconRetry = sized(ArrowClockwise24Regular);
export const IconWarning = sized(Warning24Regular);
export const IconEssay = sized(Compose24Regular);
export const IconHighlight = sized(Highlight24Regular);
export const IconCompare = sized(BranchCompare24Regular);
export const IconUnderline = sized(TextUnderline24Regular);
export const IconTrend = sized(ArrowTrending24Regular);
export const IconArrowDown = sized(ArrowDown24Regular);
export const IconSuccessCircle = sized(CheckmarkCircle24Regular);
export const IconBookmark = sized(Bookmark24Regular);
export const IconDocumentText = sized(DocumentText24Regular);
