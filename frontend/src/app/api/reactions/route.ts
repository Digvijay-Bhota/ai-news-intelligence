import { NextRequest } from 'next/server';
import { handleReactionsMutation } from '../../../utils/reactions-bff';

export const runtime = 'edge';

export async function PUT(request: NextRequest) {
  return handleReactionsMutation(request, 'PUT');
}

export async function DELETE(request: NextRequest) {
  return handleReactionsMutation(request, 'DELETE');
}
