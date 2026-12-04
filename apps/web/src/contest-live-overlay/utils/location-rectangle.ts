import type { OverlayConfig } from "../config.interface";

export interface LocationRectangle {
    sizeX: number;
    sizeY: number;
    positionX: number;
    positionY: number;
}

export function pvpTeamViewTracks({ sizeX, sizeY }: Pick<LocationRectangle, "sizeX" | "sizeY">, config: OverlayConfig, showTimeline: boolean) {
    const aspect = config.PVP_ASPECT_RATIO_WIDTH / config.PVP_ASPECT_RATIO_HEIGHT;
    const status = Math.max(0, config.PVP_TABLE_ROW_HEIGHT * config.PVP_TABLE_ROW_HEIGHT_MULTIPLIER);
    const offset = Math.max(0, config.PVP_TABLE_ROW_HEIGHT * config.PVP_TABLE_ROW_HEIGHT_OFFSET_MULTIPLIER);
    // On short canvases, reserve at least half of the height for media.
    const scale = status + offset > 0 ? Math.min(1, sizeY / (2 * (status + offset))) : 1;
    const statusHeight = status * scale;
    const offsetHeight = offset * scale;
    // Keep the primary at its native aspect when it fits, and keep both columns usable at other ratios.
    const primaryWidth = Math.min(sizeX * 2 / 3, Math.max(sizeX / 2, (sizeY - offsetHeight) * aspect));
    const secondaryWidth = sizeX - primaryWidth;
    const timelineHeight = showTimeline ? Math.min(Math.max(0, config.TIMELINE_WRAP_HEIGHT_PVP), sizeY / 4) : 0;
    const secondaryHeight = Math.min(secondaryWidth / aspect, sizeY - statusHeight - offsetHeight - timelineHeight);
    return { primaryWidth, secondaryWidth, secondaryHeight, statusHeight, offsetHeight };
}
