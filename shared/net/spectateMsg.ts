import { type Vec2, v2 } from "../utils/v2";
import type { AbstractMsg, BitStream } from "./net";

/** Maximum supported map coordinate for free-camera network updates. */
const FreeCameraMaxCoordinate = 4096;

export class SpectateMsg implements AbstractMsg {
    specBegin = false;
    specNext = false;
    specPrev = false;
    specForce = false;
    specFreeToggle = false;
    specFreeActive = false;
    freeCameraPos: Vec2 = v2.create(0, 0);
    freeCameraViewRadius = 64;

    serialize(s: BitStream) {
        s.writeBoolean(this.specBegin);
        s.writeBoolean(this.specNext);
        s.writeBoolean(this.specPrev);
        s.writeBoolean(this.specForce);
        s.writeBoolean(this.specFreeToggle);
        s.writeBoolean(this.specFreeActive);
        s.writeBits(0, 2);
        if (this.specFreeActive) {
            s.writeFloat(this.freeCameraPos.x, 0, FreeCameraMaxCoordinate, 16);
            s.writeFloat(this.freeCameraPos.y, 0, FreeCameraMaxCoordinate, 16);
            s.writeFloat(this.freeCameraViewRadius, 12, 180, 8);
        }
    }

    deserialize(s: BitStream) {
        this.specBegin = s.readBoolean();
        this.specNext = s.readBoolean();
        this.specPrev = s.readBoolean();
        this.specForce = s.readBoolean();
        this.specFreeToggle = s.readBoolean();
        this.specFreeActive = s.readBoolean();
        s.readBits(2);
        if (this.specFreeActive) {
            this.freeCameraPos = {
                x: s.readFloat(0, FreeCameraMaxCoordinate, 16),
                y: s.readFloat(0, FreeCameraMaxCoordinate, 16),
            };
            this.freeCameraViewRadius = s.readFloat(12, 180, 8);
        }
    }
}
