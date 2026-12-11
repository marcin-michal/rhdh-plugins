/*
 * Copyright Red Hat, Inc.
 * Licensed under the Apache License, Version 2.0 (the "License");
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  configApiRef,
  discoveryApiRef,
  fetchApiRef,
  useApi,
} from '@backstage/core-plugin-api';

export function useNotificationsEnabled() {
  return (
    useApi(configApiRef).getOptionalBoolean(
      'softwareIndex.notifications.enabled',
    ) === true
  );
}

interface Resource<T> {
  pending: boolean;
  data?: T;
  error?: 'unavailable' | 'failed';
}

/** FetchApi supplies the signed-in user's credentials for this plugin. */
export function useNotificationResource<T>(path: string) {
  const discovery = useApi(discoveryApiRef);
  const fetchApi = useApi(fetchApiRef);
  const active = useRef<AbortController>();
  const [state, setState] = useState<Resource<T>>({ pending: true });

  const load = useCallback(
    async (endpoint = path, options?: RequestInit) => {
      active.current?.abort();
      const controller = new AbortController();
      active.current = controller;
      const { signal } = controller;
      setState(previous => ({ pending: true, data: previous.data }));
      try {
        const base = await discovery.getBaseUrl('software-index');
        if (signal.aborted) return;
        const response = await fetchApi.fetch(`${base}${endpoint}`, {
          ...options,
          signal,
        });
        if (!response.ok) {
          if (!signal.aborted)
            setState({
              pending: false,
              error: [401, 403, 404].includes(response.status)
                ? 'unavailable'
                : 'failed',
            });
          return;
        }
        const data: T = await response.json();
        if (!signal.aborted) setState({ pending: false, data });
      } catch {
        if (!signal.aborted) setState({ pending: false, error: 'failed' });
      }
    },
    [discovery, fetchApi, path],
  );

  useEffect(() => {
    void load();
    return () => active.current?.abort();
  }, [load]);
  return { state, load };
}
