// Project panel items being dragged (dragover events can't read their data, only types).
export const MEDIA_TYPE = "application/x-splice-media"
export const drag: { media: string[] | null; clear?: () => void } = { media: null }
