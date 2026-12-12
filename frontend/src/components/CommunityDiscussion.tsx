'use client';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { CommunityPulse } from './CommunityPulse';
import type { PublicCommunityPost } from '../types';


export function CommunityDiscussion({ eventHash }: { eventHash: string }) {
  const [posts, setPosts] = useState<PublicCommunityPost[]>([]);
  const [newPost, setNewPost] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editBody, setEditBody] = useState('');
  const [replyingId, setReplyingId] = useState<string | null>(null);
  const [replyBody, setReplyBody] = useState('');
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [replies, setReplies] = useState<Record<string, PublicCommunityPost[]>>({});
  const [expandedReplies, setExpandedReplies] = useState<Record<string, boolean>>({});

  // Each post-list request takes the next id, and only the latest one may
  // update the list, cursor, error or loading state: a slower earlier request
  // (an older reload, a page for a replaced list) never overwrites newer results.
  const latestPostsRequest = useRef(0);
  // Whether a list request is in flight; the first load starts on mount.
  const [postsPending, setPostsPending] = useState(true);

  // Loads the first page, or appends the page at cursor. State changes only
  // when the request settles.
  const loadPosts = useCallback((cursor?: string) => {
    const requestId = ++latestPostsRequest.current;
    const isLatest = () => requestId === latestPostsRequest.current;
    const url = cursor
      ? `/api/v1/events/${eventHash}/community?cursor=${cursor}`
      : `/api/v1/events/${eventHash}/community`;
    return fetch(url)
      .then(res => {
        if (!res.ok) throw new Error('Failed to load posts');
        return res.json();
      })
      .then((data: { success: boolean; data: { items?: PublicCommunityPost[]; next_cursor?: string | null } }) => {
        if (!isLatest() || !data.success) return;
        const items = data.data.items || [];
        setPosts(prev => (cursor ? [...prev, ...items] : items));
        setNextCursor(data.data.next_cursor || null);
      })
      .catch((e: unknown) => {
        if (!isLatest()) return;
        setError(e instanceof Error ? e.message : 'Error loading posts');
      })
      .finally(() => {
        if (!isLatest()) return;
        setLoading(false);
        setPostsPending(false);
      });
  }, [eventHash]);

  // Load More and the reloads after a change mark the list pending first.
  const fetchPosts = (cursor?: string) => {
    setPostsPending(true);
    return loadPosts(cursor);
  };

  useEffect(() => {
    loadPosts();
    // Switching events or unmounting makes the in-flight request obsolete.
    const requests = latestPostsRequest;
    return () => { requests.current++; };
  }, [loadPosts]);

  
  const fetchReplies = async (postId: string) => {
    try {
      const res = await fetch(`/api/v1/community/posts/${postId}/replies`);
      if (res.ok) {
        const d = await res.json();
        setReplies(prev => ({...prev, [postId]: d.data.items || []}));
      }
    } catch {
      // ignore
    }
  };

  const handleToggleReplies = async (postId: string) => {
    if (expandedReplies[postId]) {
      setExpandedReplies(prev => ({...prev, [postId]: false}));
      return;
    }
    setExpandedReplies(prev => ({...prev, [postId]: true}));
    if (!replies[postId]) {
      await fetchReplies(postId);
    }
  };

  const handlePost = async () => {
    if (!newPost.trim()) return;
    try {
      const res = await fetch(`/api/v1/events/${eventHash}/community`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: newPost })
      });
      if (res.ok) {
        setNewPost('');
        setError(null);
        fetchPosts();
      } else {
        const d = await res.json();
        setError(d.error || 'Failed to post');
      }
    } catch {
      setError('Network error');
    }
  };

  const handleReply = async (parentId: string) => {
    if (!replyBody.trim()) return;
    try {
      const res = await fetch(`/api/v1/community/posts/${parentId}/replies`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: replyBody })
      });
      if (res.ok) {
        setReplyingId(null);
        setReplyBody('');
        setError(null);
        if (!expandedReplies[parentId]) {
          handleToggleReplies(parentId);
        } else {
          await fetchReplies(parentId);
        }
        fetchPosts();
      } else {
        const d = await res.json();
        setError(d.error || 'Failed to reply');
      }
    } catch {
      setError('Network error');
    }
  };

  const handleEdit = async (postId: string) => {
    if (!editBody.trim()) return;
    try {
      const res = await fetch(`/api/v1/community/posts/${postId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: editBody })
      });
      if (res.ok) {
        setEditingId(null);
        fetchPosts();
      } else {
        const d = await res.json();
        setError(d.error || 'Failed to edit');
      }
    } catch {
      setError('Network error');
    }
  };

  const handleVote = async (postId: string, isUpvoted: boolean) => {
    try {
      await fetch(`/api/v1/community/posts/${postId}/vote`, {
        method: isUpvoted ? 'DELETE' : 'PUT'
      });
      fetchPosts();
    } catch {
      setError('Network error');
    }
  };

  const handleDelete = async (postId: string) => {
    try {
      await fetch(`/api/v1/community/posts/${postId}`, { method: 'DELETE' });
      fetchPosts();
    } catch {
      setError('Network error');
    }
  };
  
  const handleReport = async (postId: string) => {
    try {
      const res = await fetch(`/api/v1/community/posts/${postId}/report`, { 
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'Inappropriate content' })
      });
      if (!res.ok) {
        const d = await res.json();
        setError(d.error || 'Failed to report');
      }
    } catch {
      setError('Network error');
    }
  };

  if (loading) return <div className="text-slate">Loading discussion...</div>;

  return (
    <div className="mt-8 border-t border-divider pt-8">
      <h2 className="text-xl font-bold text-ink mb-4">Community Discussion</h2>
      
      <CommunityPulse eventHash={eventHash} />
      
      {error && <div className="text-breaking mb-4 bg-breaking-soft border border-breaking-border p-2 rounded" role="alert">{error}</div>}

      <div className="mb-6">
        <textarea 
          className="w-full p-2 border border-border rounded-md bg-surface text-ink placeholder:text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:border-accent"
          rows={3}
          value={newPost}
          onChange={e => setNewPost(e.target.value)}
          placeholder="Share your thoughts..."
          aria-label="New post"
        />
        <button 
          className="mt-2 px-4 py-2 bg-accent-solid text-on-solid border border-accent-border rounded hover:bg-accent-solid-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          onClick={handlePost}
        >
          Post
        </button>
      </div>

      <div className="space-y-4" role="list">
        {posts.map(post => (
          <div key={post.id} className="p-4 border border-border bg-surface rounded" role="listitem">
            <div className="flex justify-between items-start mb-2">
              <span className="font-semibold text-ink">{post.author_display_name}</span>
              <span className="text-sm text-slate">{new Date(post.created_at * 1000).toLocaleString()}</span>
            </div>
            
            {editingId === post.id ? (
              <div className="mb-3">
                <textarea 
                  className="w-full p-2 border border-border rounded-md bg-surface text-ink placeholder:text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:border-accent"
                  value={editBody}
                  onChange={e => setEditBody(e.target.value)}
                  aria-label="Edit post"
                />
                <button onClick={() => handleEdit(post.id)} className="mr-2 text-accent hover:underline rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">Save</button>
                <button onClick={() => setEditingId(null)} className="text-slate hover:text-ink rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">Cancel</button>
              </div>
            ) : (
              <p className="whitespace-pre-wrap text-charcoal mb-3">{post.body}</p>
            )}
            
            <div className="flex space-x-4 text-sm">
              <button 
                className="text-slate hover:text-accent rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                onClick={() => handleVote(post.id, false)}
                aria-label="Upvote"
              >
                👍 {post.upvotes}
              </button>
              <button 
                className="text-slate hover:text-accent rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                onClick={() => { setReplyingId(post.id); setReplyBody(''); }}
              >
                Reply
              </button>
              {post.reply_count > 0 && (
                <button 
                  className="text-slate hover:text-accent rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  onClick={() => handleToggleReplies(post.id)}
                >
                  {expandedReplies[post.id] ? 'Hide Replies' : `View Replies (${post.reply_count})`}
                </button>
              )}
              <button 
                className="text-accent hover:underline rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                onClick={() => { setEditingId(post.id); setEditBody(post.body); }}
              >
                Edit
              </button>
              <button 
                className="text-breaking hover:underline rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                onClick={() => handleDelete(post.id)}
              >
                Delete
              </button>
              <button 
                className="text-developing hover:underline rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                onClick={() => handleReport(post.id)}
              >
                Report
              </button>
            </div>
            
            {replyingId === post.id && (
              <div className="mt-3 ml-4 border-l-2 border-divider pl-4">
                <textarea 
                  className="w-full p-2 border border-border rounded-md bg-surface text-ink placeholder:text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:border-accent mb-2"
                  value={replyBody}
                  onChange={e => setReplyBody(e.target.value)}
                  placeholder="Write a reply..."
                  aria-label="New reply"
                />
                <button onClick={() => handleReply(post.id)} className="mr-4 text-accent hover:underline rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">Submit Reply</button>
                <button onClick={() => setReplyingId(null)} className="text-slate hover:text-ink rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">Cancel</button>
              </div>
            )}
            
            {expandedReplies[post.id] && replies[post.id] && (
              <div className="mt-4 ml-6 space-y-3 border-l-2 border-divider pl-4" role="list">
                {replies[post.id].map(reply => (
                  <div key={reply.id} className="p-2 border border-border rounded bg-surface-subtle" role="listitem">
                    <div className="flex justify-between items-start mb-1">
                      <span className="font-semibold text-sm text-ink">{reply.author_display_name}</span>
                      <span className="text-xs text-slate">{new Date(reply.created_at * 1000).toLocaleString()}</span>
                    </div>
                    <p className="whitespace-pre-wrap text-sm text-charcoal">{reply.body}</p>
                    <div className="flex space-x-4 mt-2 text-xs">
                      <button 
                        className="text-slate hover:text-accent rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        onClick={() => handleVote(reply.id, false)}
                        aria-label="Upvote"
                      >
                        👍 {reply.upvotes}
                      </button>
                      {/* Replies cannot have replies (depth 1) so no reply button here */}
                      <button 
                        className="text-breaking hover:underline rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        onClick={async () => {
                          await fetch(`/api/v1/community/posts/${reply.id}`, { method: 'DELETE' });
                          await fetchReplies(post.id);
                          fetchPosts();
                        }}
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
        {posts.length === 0 && <p className="text-slate">No posts yet. Be the first to discuss this event!</p>}
        {nextCursor && (
          // Disabled while any list request is pending, so a page is never
          // requested twice or appended to a list a reload is replacing.
          <button
            onClick={() => fetchPosts(nextCursor)}
            disabled={postsPending}
            className="mt-4 px-4 py-2 bg-surface-subtle text-ink border border-border rounded hover:border-ink disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            Load More
          </button>
        )}
      </div>
    </div>
  );
}
