import React, { useEffect, useState } from 'react';
import { Star, Repeat, Loader2 } from 'lucide-react';
import {
  fetchOwnerDishRatings,
  type OwnerDishRatingSummaryItem,
} from '../../lib/ownerOrdersApi';

interface Props {
  tenantId?: string | null;
}

export const OwnerDishRatingsPanel: React.FC<Props> = ({ tenantId }) => {
  const [dishes, setDishes] = useState<OwnerDishRatingSummaryItem[]>([]);
  const [minThreshold, setMinThreshold] = useState<number>(5);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!tenantId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetchOwnerDishRatings(tenantId)
      .then((res) => {
        if (cancelled) return;
        setDishes(res.dishes || []);
        setMinThreshold(res.minDistinctRatingsForPublic || 5);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Could not load dish ratings.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tenantId]);

  if (!tenantId) return null;

  return (
    <div className="mt-10 bg-white/5 border border-white/10 rounded-2xl p-6">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div>
          <h2 className="text-lg font-bold text-white flex items-center gap-2">
            <Star size={18} className="text-amber-400" />
            Verified Customer Dish Ratings
          </h2>
          <p className="text-xs text-gray-400 mt-1">
            Public customer ratings appear on OrderBhojan once a dish reaches{' '}
            {minThreshold} distinct verified customer ratings.
          </p>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center gap-2 text-sm text-gray-400 py-6">
          <Loader2 size={16} className="animate-spin" />
          Loading dish ratings...
        </div>
      ) : error ? (
        <p className="text-sm text-red-400 py-4">{error}</p>
      ) : dishes.length === 0 ? (
        <p className="text-sm text-gray-400 py-4">
          No verified dish ratings yet. Ratings appear automatically after customers rate delivered orders.
        </p>
      ) : (
        <div className="space-y-3">
          {dishes.map((dish) => (
            <div
              key={dish.dishId}
              className="bg-black/30 border border-white/10 rounded-xl p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-semibold text-white">{dish.dishName}</div>
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="px-2.5 py-1 rounded-full bg-amber-500/20 text-amber-300 font-semibold">
                    ★ {dish.averageRating.toFixed(1)} ({dish.distinctRaterCount} verified)
                  </span>
                  <span className="px-2.5 py-1 rounded-full bg-white/10 text-gray-300">
                    {dish.repeatCustomerCount} repeat customers · {dish.completedOrderCount} orders
                  </span>
                  {dish.highlyReordered && (
                    <span className="px-2.5 py-1 rounded-full bg-emerald-500/20 text-emerald-300 font-semibold inline-flex items-center gap-1">
                      <Repeat size={12} /> Highly Reordered
                    </span>
                  )}
                  {!dish.publicRatingVisible && (
                    <span className="px-2.5 py-1 rounded-full bg-gray-500/20 text-gray-400">
                      Hidden publicly (&lt; {minThreshold} verified)
                    </span>
                  )}
                </div>
              </div>
              {dish.recentFeedback.length > 0 && (
                <div className="mt-2 space-y-1 border-t border-white/5 pt-2">
                  {dish.recentFeedback.map((fb, idx) => (
                    <div key={idx} className="text-xs text-gray-300">
                      <span className="text-amber-400 font-semibold">★ {fb.rating}</span>
                      {fb.reviewText ? ` — "${fb.reviewText}"` : ''}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
