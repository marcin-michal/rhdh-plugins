/*
 * Copyright Red Hat, Inc.
 * Licensed under the Apache License, Version 2.0 (the "License");
 */

import { useRouteRef } from '@backstage/core-plugin-api';
import {
  entityRouteParams,
  entityRouteRef,
} from '@backstage/plugin-catalog-react';
import { Box, Button, Flex, Link, Text } from '@backstage/ui';
import { DetailCard } from '../shared/DetailCard';
import { Timestamp } from '../shared/Timestamp';
import {
  useNotificationsEnabled,
  useNotificationResource,
} from './useNotificationResource';

interface EditionEntry {
  targetRef: string;
  title: string;
  description: string;
  observedAt: string;
}

export function NotificationEdition({ id }: { id: string }) {
  const enabled = useNotificationsEnabled();
  const validId = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id);
  return (
    <Box p={{ initial: '4', md: '6' }}>
      <DetailCard title="Your Software Index digest">
        {enabled && validId ? (
          <EditionEntries key={id} id={id} />
        ) : (
          <Text as="p">This digest is unavailable.</Text>
        )}
      </DetailCard>
    </Box>
  );
}

function EditionEntries({ id }: { id: string }) {
  const route = useRouteRef(entityRouteRef);
  const { state, load } = useNotificationResource<{ entries: EditionEntry[] }>(
    `/editions/${encodeURIComponent(id)}`,
  );
  if (state.error) {
    return (
      <>
        <Text as="p" role="alert" color="danger">
          {state.error === 'unavailable'
            ? 'This digest is unavailable for your account.'
            : 'Your digest could not be loaded.'}
        </Text>
        {state.error === 'failed' && (
          <Button onPress={() => void load()}>Retry</Button>
        )}
      </>
    );
  }
  if (!state.data)
    return (
      <Text as="p" role="status">
        Loading your digest…
      </Text>
    );
  if (!state.data.entries.length)
    return (
      <Text as="p">No entries are currently available in this digest.</Text>
    );
  return (
    <ul>
      {state.data.entries.map((entry, index) => {
        const target = entityRouteParams(entry.targetRef);
        const team = target.kind === 'group';
        return (
          <li key={index}>
            <Flex direction="column" align="start" gap="1" mb="4">
              <Text as="h3" variant="title-x-small">
                {entry.title}
              </Text>
              <Text as="p">{entry.description}</Text>
              <Text as="p" color="secondary" variant="body-small">
                Observed <Timestamp value={entry.observedAt} />
              </Text>
              <Link href={`${route(target)}${team ? '' : '/grades'}`}>
                {team ? 'View current team' : 'View current repository grades'}
              </Link>
            </Flex>
          </li>
        );
      })}
    </ul>
  );
}
