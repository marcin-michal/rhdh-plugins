/*
 * Copyright Red Hat, Inc.
 * Licensed under the Apache License, Version 2.0 (the "License");
 */

import { PYXIS_ENTITY_TYPES } from '@red-hat-developer-hub/backstage-plugin-pyxis-common';
import { stringifyEntityRef, type Entity } from '@backstage/catalog-model';
import {
  Button,
  Flex,
  Text,
  ToggleButton,
  ToggleButtonGroup,
} from '@backstage/ui';
import {
  useNotificationResource,
  useNotificationsEnabled,
} from './useNotificationResource';

type Preference = 'follow' | 'mute' | 'default';

const subscriptionScopes: Record<string, string> = {
  [PYXIS_ENTITY_TYPES.listing]: 'product listing',
  [PYXIS_ENTITY_TYPES.team]: 'team',
  [PYXIS_ENTITY_TYPES.repository]: 'repository',
};

export function GradeNotifications({ entity }: { entity: Entity }) {
  const enabled = useNotificationsEnabled();
  const scope = subscriptionScopes[String(entity.spec?.type)];
  if (!enabled || !scope) return null;
  const targetRef = stringifyEntityRef(entity);
  return (
    <PersonalPreference key={targetRef} targetRef={targetRef} scope={scope} />
  );
}

function PersonalPreference({
  targetRef,
  scope,
}: {
  targetRef: string;
  scope: string;
}) {
  const { state, load } = useNotificationResource<{
    enabled: boolean;
    preference: Preference;
  }>(`/subscriptions?${new URLSearchParams({ targetRef })}`);
  if (state.error) {
    return (
      <Flex align="center" gap="2">
        <Text as="p" role="alert" color="danger">
          Your grade notification setting is unavailable.
        </Text>
        {state.error === 'failed' && (
          <Button size="small" variant="secondary" onPress={() => void load()}>
            Reload setting
          </Button>
        )}
      </Flex>
    );
  }
  if (!state.data)
    return (
      <Text as="p" role="status" color="secondary">
        Loading your grade notification setting…
      </Text>
    );
  const { enabled, preference } = state.data;
  return (
    <Flex align="start" direction="column" gap="2">
      <Text as="p" aria-live="polite">
        Your {scope} subscription is {enabled ? 'on' : 'off'}
        {preference === 'default' ? ' by default' : ''}.
      </Text>
      <ToggleButtonGroup
        aria-label="Your grade notifications"
        selectionMode="single"
        disallowEmptySelection
        isDisabled={state.pending}
        selectedKeys={[preference]}
        onSelectionChange={selection => {
          const [value] = selection;
          if (
            (value === 'mute' || value === 'follow' || value === 'default') &&
            value !== preference
          ) {
            void load('/subscriptions', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ targetRef, preference: value }),
            });
          }
        }}
      >
        <ToggleButton id="default" size="small">
          Use default
        </ToggleButton>
        <ToggleButton id="follow" size="small">
          Follow
        </ToggleButton>
        <ToggleButton id="mute" size="small">
          Mute
        </ToggleButton>
      </ToggleButtonGroup>
    </Flex>
  );
}
