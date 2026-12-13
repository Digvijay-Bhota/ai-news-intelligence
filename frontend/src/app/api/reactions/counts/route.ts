import { NextRequest } from 'next/server';
import { handleReactionsRead } from '../../../../utils/reactions-bff';

export const runtime = 'edge';

export async function GET(request: NextRequest) {
  return handleReactionsRead(request, 'counts');
}
