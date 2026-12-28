import {Icon} from './icon.jsx';
import React,{useState} from 'react';
import {ActionIcon,Group,Popover,Text} from '@mantine/core';

// Option hints live behind an "i" icon: hover or click/focus pops the
// explanation out instead of printing it inline and cluttering the form.
export function InfoTip({text,label}){
  const [opened,setOpened]=useState(false);
  if(!text)return null;
  return <Popover opened={opened} onChange={setOpened} position="bottom-start" withArrow shadow="md"
    width="min(280px, calc(100vw - 3rem))" withinPortal={false} zIndex={10000}>
    <Popover.Target>
      <ActionIcon type="button" variant="subtle" color="gray" radius="xl" size="xs"
        aria-label={label||'Info'} data-info-tip
        onMouseEnter={()=>setOpened(true)} onMouseLeave={()=>setOpened(false)}
        onFocus={()=>setOpened(true)} onBlur={()=>setOpened(false)}
        onClick={event=>{event.preventDefault();event.stopPropagation();setOpened(value=>!value);}}
        className="info-tip">
        <Icon name="info"/>
      </ActionIcon>
    </Popover.Target>
    <Popover.Dropdown onMouseEnter={()=>setOpened(true)} onMouseLeave={()=>setOpened(false)}>
      <Text size="sm">{text}</Text>
    </Popover.Dropdown>
  </Popover>;
}

// A field/option label with its hint tucked behind the i icon.
export function InfoLabel({text,hint}){
  return <Group component="span" gap={4} wrap="nowrap" display="inline-flex">
    <span>{text}</span><InfoTip text={hint} label={typeof text==='string'?text:undefined}/>
  </Group>;
}

// A section heading with its explanation behind the i icon.
export function InfoHeading({text,hint,size='sm'}){
  return <Group gap={6} wrap="nowrap" className="info-heading">
    <Text component="h3" fw={600} size={size}>{text}</Text><InfoTip text={hint} label={typeof text==='string'?text:undefined}/>
  </Group>;
}
