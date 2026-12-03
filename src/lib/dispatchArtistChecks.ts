export const artistCheckIds = ["lettering", "orientation", "edges", "whiteInk"] as const;
export type ArtistCheckId = typeof artistCheckIds[number];

export const artistCheckInstructions: Record<ArtistCheckId, string> = {
  lettering: "逐字对照原照，核对文字内容、方向和相对位置。",
  orientation: "按原照核对主体朝向、左右关系和构图比例。",
  edges: "按本单模板核对图案边缘、拼接处与孔位的衔接。",
  whiteInk: "本单涉及镂空或白墨时，对照原照分别核对透底区与实印区。",
};
