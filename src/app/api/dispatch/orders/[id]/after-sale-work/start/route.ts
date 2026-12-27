import type { NextRequest } from "next/server";
import { z } from "zod";
import { reviewError, reviewJson } from "@/lib/dispatchReviewApi";
import { startManualAfterSaleWork } from "@/storage/database/dispatchAfterSaleWork";
import { workActor } from "../form";

const assignment = z.object({ticketNo:z.number().int().positive(),version:z.number().int().positive()});

export async function POST(request:NextRequest,ctx:{params:Promise<{id:string}>}) {
  try {
    const actor = await workActor(request);
    const expected = assignment.parse(await request.json());
    const result = await startManualAfterSaleWork((await ctx.params).id,actor,expected);
    return reviewJson({success:true,...result});
  } catch (error) { return reviewError(error); }
}
