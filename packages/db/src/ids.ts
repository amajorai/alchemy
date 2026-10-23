import mongoose from "mongoose";

const OBJECT_ID_HEX = /^[a-f\d]{24}$/i;

/** True when `id` is a 24-char hex ObjectId string. */
export function isObjectIdString(id: string): boolean {
	return OBJECT_ID_HEX.test(id) && mongoose.isValidObjectId(id);
}

export function toObjectId(id: string): mongoose.Types.ObjectId {
	return new mongoose.Types.ObjectId(id);
}
