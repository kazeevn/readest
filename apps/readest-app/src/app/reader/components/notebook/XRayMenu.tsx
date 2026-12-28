import React from 'react';
import { LuFileUp, LuRefreshCw, LuTrash2 } from 'react-icons/lu';
import { MdStop } from 'react-icons/md';
import { PiDotsThreeVerticalBold } from 'react-icons/pi';

import Dropdown from '@/components/Dropdown';
import { useDropdownContext } from '@/context/DropdownContext';
import Menu from '@/components/Menu';
import MenuItem from '@/components/MenuItem';
import { useResponsiveSize } from '@/hooks/useResponsiveSize';
import { useEnv } from '@/context/EnvContext';
import { useFileSelector } from '@/hooks/useFileSelector';
import { eventDispatcher } from '@/utils/event';
import { useTranslation } from '@/hooks/useTranslation';
import {
  clearBookXRay,
  importBookXRay,
  stopXRayUpdate,
  updateXRay,
  useXRayStore,
} from '@/services/xray/xrayService';
import { useBookXRay } from '../../hooks/useBookXRay';

const XRayMenu: React.FC<{ bookKey: string }> = ({ bookKey }) => {
  const _ = useTranslation();
  const iconSize18 = useResponsiveSize(18);
  const xray = useBookXRay(bookKey);
  const running = useXRayStore((s) => s.updates[bookKey.split('-')[0]!]?.running);
  const dropdown = useDropdownContext();
  const { appService } = useEnv();
  const { selectFiles } = useFileSelector(appService, _);
  const [importing, setImporting] = React.useState(false);

  const pickFile = async () => {
    if (!appService || running || importing) return;
    setImporting(true);
    try {
      const { files, error } = await selectFiles({
        type: 'generic',
        accept: '.json,application/json',
        extensions: ['json'],
        multiple: false,
        dialogTitle: _('Import X-Ray'),
      });
      if (error) throw new Error(error);
      const [picked] = files;
      if (!picked) return;
      const content = picked.file
        ? await picked.file.text()
        : ((await appService.readFile(picked.path!, 'None', 'text')) as string);
      const result = await importBookXRay(
        bookKey,
        content,
        _('Replace this book’s X-Ray? This also affects devices that sync Book Data.'),
      );
      if (result === 'cancelled') return;
      const messages = {
        imported: _('X-Ray imported.'),
        invalid: _('Invalid X-Ray file.'),
        mismatch: _('This X-Ray belongs to a different book or edition.'),
      };
      eventDispatcher.dispatch('toast', {
        type: result === 'imported' ? 'success' : 'warning',
        message: messages[result],
        timeout: 3000,
      });
    } catch (error) {
      console.warn('Failed to import X-Ray', error);
      eventDispatcher.dispatch('toast', {
        type: 'error',
        message: _('Failed to import X-Ray.'),
        timeout: 3000,
      });
    } finally {
      setImporting(false);
    }
  };

  if (!xray)
    return (
      <button
        type='button'
        className='btn btn-ghost btn-sm'
        disabled={running || importing}
        onClick={pickFile}
        aria-label={_('Import X-Ray')}
        title={_('Import X-Ray')}
      >
        <LuFileUp size={iconSize18} />
        {_('Import')}
      </button>
    );
  return (
    <>
      {/* The menu closes on Update: this is where a screen reader hears it run. */}
      <span role='status' className='flex'>
        {running && (
          <>
            <span aria-hidden='true' className='loading loading-spinner loading-xs eink:hidden' />
            <span className='sr-only'>{_('Updating X-Ray…')}</span>
          </>
        )}
      </span>
      <Dropdown
        label={_('More actions')}
        className='dropdown-bottom dropdown-end'
        buttonClassName='btn btn-ghost btn-circle h-8 min-h-8 w-8 p-0'
        toggleButton={<PiDotsThreeVerticalBold size={iconSize18} />}
      >
        <Menu
          className='dropdown-content no-triangle z-20 mt-1 shadow-2xl'
          onCancel={() => dropdown?.closeAll()}
        >
          <MenuItem
            label={running ? _('Stop') : _('Update X-Ray')}
            Icon={running ? MdStop : LuRefreshCw}
            transient
            onClick={() => (running ? stopXRayUpdate(bookKey) : void updateXRay(bookKey))}
          />
          <MenuItem
            label={_('Import X-Ray')}
            Icon={LuFileUp}
            transient
            disabled={running || importing}
            onClick={pickFile}
          />
          <MenuItem
            label={_('Clear X-Ray')}
            Icon={LuTrash2}
            transient
            onClick={() =>
              void clearBookXRay(
                bookKey,
                _('Clear the X-Ray of this book?'),
                _('Clear the X-Ray of this book? Devices that sync Book Data will clear it too.'),
              )
            }
          />
        </Menu>
      </Dropdown>
    </>
  );
};

export default XRayMenu;
